-- PM-681: consume the integrated exact-listing representation; do not change its identity writer.
begin;
create or replace function public.engine_record_price_comparison_v1(
 p_org uuid,p_actor uuid,p_item uuid,p_identifier uuid,p_offer jsonb,p_request jsonb
) returns uuid language plpgsql security definer set search_path='' as $$
declare
 v_item public.inventory_items%rowtype; v_identifier public.item_identifiers%rowtype;
 v_now timestamptz:=clock_timestamp(); v_id uuid; v_vendor uuid; v_store text; v_existing jsonb; v_pack integer;
begin
 if not exists(select 1 from public.users where id=p_actor and organization_id=p_org and role<>'staff') then
  raise exception 'Price research permission required' using errcode='42501';
 end if;
 select * into v_item from public.inventory_items where id=p_item and organization_id=p_org;
 select * into v_identifier from public.item_identifiers where id=p_identifier and organization_id=p_org
  and canonical_item_id=v_item.canonical_item_id and selected_listing is not null;
 if v_item.id is null or v_identifier.id is null
  or not exists(select 1 from public.rooms where id=v_item.room_id and organization_id=p_org
    and location_id::text=p_request->>'destinationId') then
  raise exception 'Exact product and destination unavailable' using errcode='42501';
 end if;
 v_pack:=(v_identifier.selected_listing#>>'{identity,packSize}')::integer;
 if v_pack is null or v_pack<1 or p_offer->>'version' is distinct from 'c15-comparison-v1'
  or p_offer->>'organizationId' is distinct from p_org::text
  or p_offer->>'productId' is distinct from v_item.canonical_item_id::text
  or p_request->>'organizationId' is distinct from p_org::text
  or p_request->>'productId' is distinct from v_item.canonical_item_id::text
  or p_offer->>'destinationId' is distinct from p_request->>'destinationId'
  or p_request->>'baseUnit' is distinct from v_identifier.selected_listing#>>'{identity,unit}'
  or p_request->>'variant' is distinct from p_offer->>'variant'
  or p_request->>'condition' is distinct from p_offer->>'condition'
  or p_request->>'currency' is distinct from p_offer->>'currency'
  or p_request->>'exponent' is distinct from p_offer->>'exponent'
  or p_offer#>>'{source,url}' is distinct from v_identifier.selected_listing#>>'{identity,productUrl}'
  or p_offer#>>'{conversion,evidenceId}' is distinct from 'selected-listing:'||p_identifier::text
  or p_offer#>>'{conversion,numerator}' is distinct from v_pack::text
  or p_offer#>>'{conversion,denominator}' is distinct from '1'
  or p_offer#>>'{conversion,toUnit}' is distinct from v_identifier.selected_listing#>>'{identity,unit}'
  or p_offer#>>'{costs,price,state}' is distinct from 'known'
  or p_offer#>>'{costs,price,basis}' is distinct from 'per_pack'
  or p_offer->>'currency' is distinct from 'USD' or p_offer->>'exponent' is distinct from '2'
  or nullif(p_offer->>'offerId','') is null
  or not coalesce(p_offer#>>'{costs,price,amountMinor}' ~ '^(0|[1-9][0-9]{0,11})$',false)
  or not coalesce(p_request->>'requiredUnits' ~ '^[1-9][0-9]{0,8}$',false)
  or (p_offer#>>'{source,observedAt}')::timestamptz>v_now
  or p_offer#>>'{source,observedAt}' is null or pg_column_size(p_request)+pg_column_size(p_offer)>65536 then
  raise exception 'Invalid retained comparison evidence' using errcode='22023';
 end if;
 -- PM-629's exact listing identifier deliberately has vendor_id NULL. Its existing price
 -- row carries the storefront. Reuse it; never reinterpret the raw C15 seller identity.
 select vendor_id into v_vendor from public.vendor_prices where organization_id=p_org
  and canonical_item_id is not distinct from v_item.canonical_item_id
  and source=p_offer#>>'{source,url}' order by quoted_at desc,id limit 1;
 if v_vendor is null then
  v_store:=split_part(p_offer->>'listingId',':',1);
  if v_store not in ('amazon','walmart') then
   raise exception 'Verified storefront unavailable' using errcode='22023';
  end if;
  select id into v_vendor from public.vendors where organization_id=p_org and lower(name)=v_store order by id limit 1;
  if v_vendor is null then
   insert into public.vendors(organization_id,name,website,trust_score,in_universe)
   values(p_org,initcap(v_store),'https://www.'||v_store||'.com',50,false)
   on conflict(organization_id,name) do update set name=excluded.name returning id into v_vendor;
  end if;
 end if;
 -- First acceptance is the knowledge timestamp. A replay never backdates it or refreshes a quote.
 perform pg_advisory_xact_lock(hashtextextended(p_org::text||(p_offer->>'offerId'),0));
 select id,comparison_evidence into v_id,v_existing from public.vendor_prices
 where organization_id=p_org and comparison_evidence#>>'{offer,offerId}'=p_offer->>'offerId'
  and comparison_evidence#>>'{offer,destinationId}'=p_offer->>'destinationId'
  and comparison_evidence#>>'{request,requiredUnits}'=p_request->>'requiredUnits';
 if found then
  if v_existing->'offer' is distinct from p_offer then
   raise exception 'Conflicting quote replay' using errcode='23505';
  end if;
  return v_id;
 end if;
 insert into public.vendor_prices(organization_id,vendor_id,inventory_item_id,canonical_item_id,
  unit_price,pack_size,shipping,currency,is_current,quoted_at,source,created_at,comparison_evidence)
 values(p_org,v_vendor,p_item,v_item.canonical_item_id,
  (p_offer#>>'{costs,price,amountMinor}')::numeric/100/v_pack,v_pack,0,'USD',false,
  (p_offer#>>'{source,observedAt}')::timestamptz,p_offer#>>'{source,url}',v_now,
  jsonb_build_object('version','stored-comparison-v1','offer',p_offer,
    'request',jsonb_set(p_request,'{asOf}',to_jsonb(v_now)),'availableAt',v_now)) returning id into v_id;
 return v_id;
end $$;
revoke all on function public.engine_record_price_comparison_v1(uuid,uuid,uuid,uuid,jsonb,jsonb)
 from public,anon,authenticated;
grant execute on function public.engine_record_price_comparison_v1(uuid,uuid,uuid,uuid,jsonb,jsonb) to service_role;
commit;
