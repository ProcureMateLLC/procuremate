-- PM-659 / C04: complete, scoped reads of the existing financial ledger.
begin;

-- This helper is private. The public boundary below authenticates and validates
-- every scope before invoking it. Current item placement is an allocation scope,
-- never proof of where a historical delivery physically arrived.
create function public.spend_metric_rows_v1(p_org uuid,p_request jsonb)
returns table(id uuid, value jsonb, eligible boolean, ingested_at timestamptz)
language sql stable security definer set search_path='' as $$
 with recursive evidence_rights as (
  -- Only the posting evidence supplies these financial values. A separately
  -- linked receipt neither licenses its own use nor revokes an independently
  -- permitted invoice. Revoking the posting evidence excludes its whole lineage.
  select e.claim_id,e.own_analytics allowed,e.ingested_at
  from public.purchase_source_claims c join public.purchase_evidence e
   on e.id=(c.receipt->>'evidenceId')::uuid and e.claim_id=c.id and e.organization_id=c.organization_id
  where c.organization_id=p_org
 ), facts as materialized (
  select s.*,coalesce(e.allowed,false) allowed,e.ingested_at,
   case when p_request->>'dateBasis'='purchase_business_date' then s.business_date
    else coalesce((s.source_occurred_at at time zone (p_request->>'timezone'))::date,s.business_date) end effective_date,
   case when s.amount_basis='cash' or s.amount_basis=p_request->>'amountBasis' then s.amount_minor
    when p_request->>'amountBasis'='merchandise_net' and s.merchandise_minor is not null
     then s.merchandise_minor+coalesce((select sum((a->>'amountMinor')::numeric)
       from jsonb_array_elements(s.adjustments) a where a->>'kind' in ('line_discount','document_discount')),0)
    else null end metric_amount
  from public.spend_events s left join evidence_rights e on e.claim_id=s.claim_id
  where s.organization_id=p_org and s.verification_state='verified'
 ), ancestry as (
  select f.id root_id,f.id from facts f where f.original_event_id is null
  union all select a.root_id,f.id from ancestry a join facts f on f.original_event_id=a.id
 ), lineage as (
  select a.root_id,bool_and(f.allowed) allowed from ancestry a join facts f on f.id=a.id group by a.root_id
 ), lineage_by_fact as materialized (
  -- One lookup map avoids rescanning the materialized facts for every root when
  -- a just-imported tenant has not yet acquired planner statistics.
  select coalesce(jsonb_object_agg(a.id::text,l.allowed),'{}') allowed
  from ancestry a join lineage l on l.root_id=a.root_id
 ), allocations as (
  select a.spend_event_id,
   sum(a.amount_minor) filter(where a.allocation_basis='unallocated') unallocated,
   sum(a.amount_minor) filter(where a.allocation_basis='financial_fact') financial
  from public.spend_evidence_allocations a where a.organization_id=p_org group by a.spend_event_id
 ), used_commitments as (
  select a.related_event_id,sum(a.amount_minor) amount,bool_and(coalesce((rights.allowed->>f.id::text)::boolean,false)) allowed,
   array_agg(distinct a.spend_event_id order by a.spend_event_id) fact_ids
  from public.spend_evidence_allocations a join facts f on f.id=a.spend_event_id cross join lineage_by_fact rights
  where a.organization_id=p_org and a.allocation_basis='financial_fact'
   and f.measure_kind='verified_purchase' and f.effective_date<(p_request->>'end')::date
  group by a.related_event_id
 ), commitment_family as (
  select a.root_id,sum(f.amount_minor) source_amount,
   case when count(*) filter(where f.metric_amount is null)>0 then null else sum(f.metric_amount) end metric_amount,
   array_agg(f.id order by f.id) fact_ids
  from ancestry a join facts f on f.id=a.id
  where f.measure_kind='order_commitment' and f.effective_date<(p_request->>'end')::date group by a.root_id
 ), selected as (
  select f.*,coalesce((rights.allowed->>f.id::text)::boolean,false) lineage_allowed,i.room_id,r.location_id,
   i.display_name current_name,
   case when f.measure_kind='order_commitment' then
    case when u.allowed is false then null
      when f.amount_basis=p_request->>'amountBasis' then cf.metric_amount-coalesce(u.amount,0)
      when coalesce(u.amount,0)=0 then cf.metric_amount
      when cf.source_amount=u.amount then 0 else null end
    else f.metric_amount end effective_amount,
   case when f.measure_kind='order_commitment' then
    (select array_agg(distinct x order by x) from unnest(cf.fact_ids||coalesce(u.fact_ids,'{}'::uuid[])) x)
    else array[f.id] end contributing_ids,
   case when f.measure_kind='order_commitment' and (cardinality(cf.fact_ids)>1 or coalesce(u.amount,0)<>0) then null
    when f.amount_basis=p_request->>'amountBasis' or f.amount_basis='cash' then coalesce(a.unallocated,0)
    when coalesce(a.unallocated,0)=0 then 0 else null end unallocated_amount,
   case when f.measure_kind in ('cash_settlement','cash_refund') then f.amount_minor-coalesce(a.financial,0) else 0 end unmatched_amount
  from facts f cross join lineage_by_fact rights
  left join public.inventory_items i on i.id=f.inventory_item_id and i.organization_id=p_org
  left join public.rooms r on r.id=i.room_id and r.organization_id=p_org
  left join allocations a on a.spend_event_id=f.id
  left join commitment_family cf on cf.root_id=f.id
  left join used_commitments u on u.related_event_id=f.id
  where f.effective_date>=(p_request->>'start')::date and f.effective_date<(p_request->>'end')::date
   and ((p_request->>'dateBasis'='purchase_business_date' and f.measure_kind in ('verified_purchase','supplier_credit'))
    or (p_request->>'dateBasis'='payment_settlement_at' and f.measure_kind in ('cash_settlement','cash_refund'))
    or (p_request->>'dateBasis'='commitment_at' and f.measure_kind='order_commitment' and f.original_event_id is null))
   and (p_request#>'{filters,roomIds}'='null'::jsonb or i.room_id::text in (select jsonb_array_elements_text(p_request#>'{filters,roomIds}')))
   and (p_request#>'{filters,buildingIds}'='null'::jsonb or r.location_id::text in (select jsonb_array_elements_text(p_request#>'{filters,buildingIds}')))
   and (p_request#>'{filters,productIds}'='null'::jsonb or f.canonical_item_id::text in (select jsonb_array_elements_text(p_request#>'{filters,productIds}')))
   and (p_request#>>'{filters,supplier}' is null or lower(btrim(f.vendor_name))=lower(btrim(p_request#>>'{filters,supplier}')))
   and (p_request#>>'{filters,category}' is null or f.category=p_request#>>'{filters,category}')
   and (p_request#>>'{filters,currency}' is null or f.currency=p_request#>>'{filters,currency}')
   and (p_request#>>'{filters,buyerScope}'='all'
    or (p_request#>>'{filters,buyerScope}'='team' and f.buyer_user_id is null)
    or (p_request#>>'{filters,buyerScope}'='buyer' and f.buyer_user_id=(p_request#>>'{filters,buyerId}')::uuid))
 ) select s.id,jsonb_build_object(
  'id',s.id,'claimId',s.claim_id,'contributingFactIds',s.contributing_ids,'measureKind',s.measure_kind,
  'amountMinor',s.effective_amount::text,'sourceAmountMinor',s.amount_minor::text,'currency',s.currency,'exponent',s.currency_exponent,
  'sourceAmountBasis',s.amount_basis,'businessDate',s.business_date::text,'effectiveDate',s.effective_date::text,
  'occurredAt',s.source_occurred_at,'datePrecision',case when p_request->>'dateBasis'<>'purchase_business_date' and s.source_occurred_at is not null then 'instant' else 'date' end,
  'originalEventId',s.original_event_id,'productId',s.canonical_item_id,'inventoryItemId',s.inventory_item_id,
  'itemName',coalesce(s.item_name,s.current_name),'roomId',s.room_id,'buildingId',s.location_id,
  'supplier',nullif(lower(btrim(s.vendor_name)),''),'category',nullif(s.category,''),'buyerId',s.buyer_user_id,
  'quantity',s.exact_quantity,'unit',s.tracking_unit,'unallocatedMinor',s.unallocated_amount::text,'unmatchedMinor',s.unmatched_amount::text
 ),s.lineage_allowed,s.ingested_at from selected s
$$;
revoke all on function public.spend_metric_rows_v1(uuid,jsonb) from public,anon,authenticated,service_role;

create function public.load_spend_metrics_v1(p_org uuid,p_request jsonb) returns jsonb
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
  raise exception using errcode='40001',message='snapshot_changed: Spend changed; restart the drilldown'; end if;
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
revoke all on function public.load_spend_metrics_v1(uuid,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.load_spend_metrics_v1(uuid,jsonb) to authenticated;
commit;
