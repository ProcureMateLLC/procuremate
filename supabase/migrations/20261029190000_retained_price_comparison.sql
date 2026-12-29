-- PM-681: retain the existing C15 producer's evidence in the existing price history.
-- No new offer normalizer, catalog, financial fact or stock effect.
begin;
alter table public.vendor_prices add column comparison_evidence jsonb;
create unique index vendor_prices_comparison_receipt on public.vendor_prices
 (organization_id, (comparison_evidence #>> '{offer,offerId}'),
  (comparison_evidence #>> '{offer,destinationId}'),
  (comparison_evidence #>> '{request,requiredUnits}'))
 where comparison_evidence is not null;

create function public.guard_price_comparison_evidence_v1() returns trigger
language plpgsql set search_path='' as $$
begin
 if tg_op='DELETE' then
  if old.comparison_evidence is not null and coalesce(current_setting('role',true),'') not in ('service_role','none') then
   raise exception 'Trusted price evidence writer required' using errcode='42501';
  end if;
  return old;
 end if;
 if (case when tg_op='INSERT' then new.comparison_evidence is not null
     else old.comparison_evidence is not null or new.comparison_evidence is not null end)
    and coalesce(current_setting('role',true),'') not in ('service_role','none') then
  raise exception 'Trusted price evidence writer required' using errcode='42501';
 end if;
 return new;
end $$;
create trigger vendor_prices_comparison_guard before insert or update or delete on public.vendor_prices
for each row execute function public.guard_price_comparison_evidence_v1();
revoke all on function public.guard_price_comparison_evidence_v1() from public,anon,authenticated;

create function public.engine_record_price_comparison_v1(
 p_org uuid,p_actor uuid,p_item uuid,p_identifier uuid,p_offer jsonb,p_request jsonb
) returns uuid language plpgsql security definer set search_path='' as $$
declare
 v_item public.inventory_items%rowtype; v_identifier public.item_identifiers%rowtype;
 v_now timestamptz:=clock_timestamp(); v_id uuid; v_existing jsonb; v_pack integer;
begin
 if not exists(select 1 from public.users where id=p_actor and organization_id=p_org and role<>'staff') then
  raise exception 'Price research permission required' using errcode='42501';
 end if;
 select * into v_item from public.inventory_items where id=p_item and organization_id=p_org;
 select * into v_identifier from public.item_identifiers where id=p_identifier and organization_id=p_org
  and canonical_item_id=v_item.canonical_item_id and selected_listing is not null;
 if v_item.id is null or v_identifier.id is null or v_identifier.vendor_id is null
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
 values(p_org,v_identifier.vendor_id,p_item,v_item.canonical_item_id,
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
