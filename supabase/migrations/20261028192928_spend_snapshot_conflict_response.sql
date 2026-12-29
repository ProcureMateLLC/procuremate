-- PM-659: a changed spend snapshot cannot succeed by retrying the same cursor.
-- PT409 returns the existing conflict contract without PostgREST 14 serialization retries.
-- Only this error code changes; aggregate, fingerprint, scope, signature and grants are preserved.
begin;
set local lock_timeout = '10s';

create or replace function public.load_spend_metrics_v1(p_org uuid,p_request jsonb) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare
 v_org uuid:=public.current_organization_id(); v_start date; v_end date; v_size integer;
 v_after uuid; v_expected text; v_fingerprint text; v_rows jsonb; v_buckets jsonb; v_page jsonb;
 v_count bigint; v_excluded bigint; v_unknown bigint; v_unlocated bigint; v_latest timestamptz;
 v_unverified bigint; v_undated bigint; v_pending bigint; v_next text; v_field text;
begin
 if auth.role() is distinct from 'authenticated' or auth.uid() is null or v_org is null or p_org is distinct from v_org then
  raise exception using errcode='42501',message='forbidden: Spend scope unavailable'; end if;
 perform public.purchase_assert_object_v1(p_request,
  array['start','end','timezone','dateBasis','amountBasis','currencyMode','filters','pageSize','cursor'],
  array['start','end','timezone','dateBasis','amountBasis','currencyMode','filters','pageSize','cursor']);
 perform public.purchase_assert_object_v1(p_request->'filters',
  array['roomIds','buildingIds','productIds','supplier','category','buyerId','buyerScope','currency'],
  array['roomIds','buildingIds','productIds','supplier','category','buyerId','buyerScope','currency']);
 if octet_length(p_request::text)>100000 or coalesce(p_request->>'start','')!~'^\d{4}-\d{2}-\d{2}$'
  or coalesce(p_request->>'end','')!~'^\d{4}-\d{2}-\d{2}$'
  or coalesce(p_request->>'dateBasis','') not in ('purchase_business_date','payment_settlement_at','commitment_at')
  or coalesce(p_request->>'amountBasis','') not in ('gross','merchandise_net')
  or p_request->>'currencyMode' is distinct from 'group_original'
  or not exists(select 1 from pg_timezone_names where name=p_request->>'timezone')
  or coalesce(p_request#>>'{filters,buyerScope}','') not in ('all','team','buyer')
  or ((p_request#>>'{filters,buyerScope}'='buyer')<>(p_request#>>'{filters,buyerId}' is not null))
  or coalesce(p_request->>'pageSize','')!~'^[1-9][0-9]{0,2}$' then
  raise exception using errcode='22023',message='invalid: Unsupported spend scope'; end if;
 v_start:=(p_request->>'start')::date; v_end:=(p_request->>'end')::date; v_size:=(p_request->>'pageSize')::integer;
 if v_start>=v_end or v_size>500 then raise exception using errcode='22023',message='invalid: Spend window or page size'; end if;
 foreach v_field in array array['supplier','category','buyerId','currency'] loop
  if jsonb_typeof(p_request->'filters'->v_field) not in ('string','null') or length(p_request->'filters'->>v_field)>300 then
   raise exception using errcode='22023',message='invalid: Spend filter'; end if;
 end loop;
 if p_request#>>'{filters,currency}' is not null and p_request#>>'{filters,currency}'!~'^[A-Z]{3}$' then
  raise exception using errcode='22023',message='invalid: Currency filter'; end if;
 foreach v_field in array array['roomIds','buildingIds','productIds'] loop
  if p_request->'filters'->v_field<>'null'::jsonb then
   if jsonb_typeof(p_request->'filters'->v_field)<>'array' or jsonb_array_length(p_request->'filters'->v_field)>1000 then
    raise exception using errcode='22023',message='invalid: Scoped IDs must be a bounded array'; end if;
   if exists(select 1 from jsonb_array_elements_text(p_request->'filters'->v_field) x where
    (v_field='roomIds' and not exists(select 1 from public.rooms where id=x::uuid and organization_id=v_org))
    or (v_field='buildingIds' and not exists(select 1 from public.locations where id=x::uuid and organization_id=v_org))
    or (v_field='productIds' and not exists(select 1 from public.inventory_items where canonical_item_id=x::uuid and organization_id=v_org)
      and not exists(select 1 from public.spend_events where canonical_item_id=x::uuid and organization_id=v_org))) then
    raise exception using errcode='42501',message='forbidden: Spend filter unavailable'; end if;
  end if;
 end loop;
 if p_request#>>'{filters,buyerId}' is not null and not exists(select 1 from public.users where id=(p_request#>>'{filters,buyerId}')::uuid and organization_id=v_org) then
  raise exception using errcode='42501',message='forbidden: Buyer unavailable'; end if;
 if p_request->>'cursor' is not null then
  if p_request->>'cursor'!~'^[a-f0-9]{64}:[a-f0-9-]{36}$' then raise exception using errcode='22023',message='invalid: Spend cursor'; end if;
  v_expected:=split_part(p_request->>'cursor',':',1); v_after:=split_part(p_request->>'cursor',':',2)::uuid;
 end if;
 -- One stable statement snapshot, uncapped. Never expose or sum ineligible facts.
 select coalesce(jsonb_agg(value order by id) filter(where eligible),'[]'),
  count(*) filter(where not eligible),max(ingested_at) filter(where eligible)
  into v_rows,v_excluded,v_latest from public.spend_metric_rows_v1(v_org,p_request);
 v_count:=jsonb_array_length(v_rows);
 select count(*) filter(where r->>'amountMinor' is null),count(*) filter(where r->>'roomId' is null)
  into v_unknown,v_unlocated from jsonb_array_elements(v_rows) r;
 -- P07 classifications remain coverage, never an invoice-plus-intent money sum.
 select count(*) filter(where value->>'classification' in ('unverified_intent','needs_review','pending')),
  count(*) filter(where value->>'classification' in ('unverified_intent','needs_review','pending') and value#>>'{legacy,storedDate}' is null)
  into v_unverified,v_undated from public.purchase_history_sources_v1();
 select count(*) into v_pending from public.invoice_capture_reviews where organization_id=v_org and state in ('pending','needs_review');
 v_fingerprint:=encode(extensions.digest(v_org::text||(p_request-'cursor'-'pageSize')::text||v_rows::text||v_excluded::text||v_unverified::text||v_undated::text||v_pending::text,'sha256'),'hex');
 if v_expected is not null and v_expected<>v_fingerprint then
  raise exception using errcode='PT409',message='snapshot_changed: Spend changed; restart the drilldown'; end if;
 with expanded as (
  select r,d.dimension,d.key,d.label from jsonb_array_elements(v_rows) r cross join lateral (values
   ('total',null::text,'All matched facts'),
   ('supplier',r->>'supplier',coalesce(r->>'supplier','Supplier unknown')),
   ('category',r->>'category',coalesce(r->>'category','Uncategorized')),
   ('product',r->>'productId',case when r->>'productId' is null then 'Product unallocated' else coalesce(r->>'itemName',r->>'productId') end),
   ('buyer',r->>'buyerId',coalesce(r->>'buyerId','Team / buyer unknown')),
   ('month',left(r->>'effectiveDate',7),left(r->>'effectiveDate',7)),
   ('room',r->>'roomId',coalesce(r->>'roomId','Room unallocated')),
   ('building',r->>'buildingId',coalesce(r->>'buildingId','Building unallocated'))
  ) d(dimension,key,label)
 ), grouped as (
  select dimension,key,min(label) label,r->>'currency' currency,(r->>'exponent')::integer exponent,
   count(*) n,count(*) filter(where r->>'amountMinor' is null) unknown_n,
   count(*) filter(where r->>'quantity' is null) unknown_quantity_n,
   coalesce(sum((r->>'amountMinor')::numeric),0) known_amount,
   case when count(*) filter(where r->>'unallocatedMinor' is null)>0 then null else sum((r->>'unallocatedMinor')::numeric) end unallocated,
   case when count(*) filter(where r->>'unmatchedMinor' is null)>0 then null else sum((r->>'unmatchedMinor')::numeric) end unmatched
  from expanded group by dimension,key,r->>'currency',(r->>'exponent')::integer
 ) select coalesce(jsonb_agg(jsonb_build_object('dimension',dimension,'key',key,'label',label,'currency',currency,'exponent',exponent,
  'amountMinor',case when unknown_n>0 then null else known_amount::text end,'knownMinor',known_amount::text,'factCount',n,
  'unknownAmountCount',unknown_n,'unknownQuantityCount',unknown_quantity_n,'unallocatedMinor',unallocated::text,'unmatchedMinor',unmatched::text)
  order by dimension,key nulls first,currency,exponent),'[]') into v_buckets from grouped;
 select coalesce(jsonb_agg(r order by r->>'id'),'[]') into v_page from (
  select r from jsonb_array_elements(v_rows) r where v_after is null or (r->>'id')::uuid>v_after order by r->>'id' limit v_size+1
 ) page;
 if jsonb_array_length(v_page)>v_size then
  v_next:=v_fingerprint||':'||(v_page->(v_size-1)->>'id'); v_page:=v_page-v_size;
 end if;
 return jsonb_build_object('metricVersion','spend-metrics-v1','contractVersion','restock-v2-binding-2026-10-25-draft.1',
  'organizationId',v_org,'request',p_request,'view',case p_request->>'dateBasis' when 'purchase_business_date' then 'purchase' when 'payment_settlement_at' then 'cash' else 'commitment' end,
  'buckets',v_buckets,'facts',v_page,'fingerprint',v_fingerprint,'next',v_next,
  'coverage',jsonb_build_object('complete',true,'scope','recorded_facts','sourceCoverage','unknown','factCount',v_count,'excludedFactCount',v_excluded,
   'unknownAmountCount',v_unknown,'unlocatedFactCount',v_unlocated,'unverifiedOrganizationCount',v_unverified,'unverifiedUnknownDateCount',v_undated,'pendingReviewCount',v_pending),
  'freshness',jsonb_build_object('analyticsReadAt',statement_timestamp(),'latestIngestedAt',v_latest,'sourceSync',null,'effectiveThrough',null));
end $$;

commit;
