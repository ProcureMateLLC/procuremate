-- PM-685 / C04: make the correction-parent predicate explicit for planning.
-- A root cannot satisfy this equality join; excluding null parents preserves
-- every correction and source-rights lineage while reducing recursive cost.
-- This does not change reader deadlines, JIT settings, signatures or grants.
begin;
create or replace function public.spend_metric_rows_v1(p_org uuid,p_request jsonb)
returns table(id uuid, value jsonb, eligible boolean, ingested_at timestamptz)
language plpgsql stable security definer set search_path='' as $$
begin
 return query execute $scope$
 with recursive evidence_rights as (
  -- Only the posting evidence supplies these financial values. A separately
  -- linked receipt neither licenses its own use nor revokes an independently
  -- permitted invoice. Revoking the posting evidence excludes its whole lineage.
  select e.claim_id,e.own_analytics allowed,e.ingested_at
  from public.purchase_source_claims c join public.purchase_evidence e
   on e.id=(c.receipt->>'evidenceId')::uuid and e.claim_id=c.id and e.organization_id=c.organization_id
  where c.organization_id=$1
 ), facts as materialized (
  select s.*,coalesce(e.allowed,false) allowed,e.ingested_at,
   case when $2->>'dateBasis'='purchase_business_date' then s.business_date
    else coalesce((s.source_occurred_at at time zone ($2->>'timezone'))::date,s.business_date) end effective_date,
   case when s.amount_basis='cash' or s.amount_basis=$2->>'amountBasis' then s.amount_minor
    when $2->>'amountBasis'='merchandise_net' and s.merchandise_minor is not null
     then s.merchandise_minor+coalesce((select sum((a->>'amountMinor')::numeric)
       from jsonb_array_elements(s.adjustments) a where a->>'kind' in ('line_discount','document_discount')),0)
    else null end metric_amount
  from public.spend_events s left join evidence_rights e on e.claim_id=s.claim_id
  where s.organization_id=$1 and s.verification_state='verified'
 ), ancestry as (
  select f.id root_id,f.id from facts f where f.original_event_id is null
  union all select a.root_id,f.id from ancestry a join facts f on f.original_event_id=a.id where f.original_event_id is not null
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
  from public.spend_evidence_allocations a where a.organization_id=$1 group by a.spend_event_id
 ), used_commitments as (
  select a.related_event_id,sum(a.amount_minor) amount,bool_and(coalesce((rights.allowed->>f.id::text)::boolean,false)) allowed,
   array_agg(distinct a.spend_event_id order by a.spend_event_id) fact_ids
  from public.spend_evidence_allocations a join facts f on f.id=a.spend_event_id cross join lineage_by_fact rights
  where a.organization_id=$1 and a.allocation_basis='financial_fact'
   and f.measure_kind='verified_purchase' and f.effective_date<($2->>'end')::date
  group by a.related_event_id
 ), commitment_family as (
  select a.root_id,sum(f.amount_minor) source_amount,
   case when count(*) filter(where f.metric_amount is null)>0 then null else sum(f.metric_amount) end metric_amount,
   array_agg(f.id order by f.id) fact_ids
  from ancestry a join facts f on f.id=a.id
  where f.measure_kind='order_commitment' and f.effective_date<($2->>'end')::date group by a.root_id
 ), selected as (
  select f.*,coalesce((rights.allowed->>f.id::text)::boolean,false) lineage_allowed,i.room_id,r.location_id,
   i.display_name current_name,
   case when f.measure_kind='order_commitment' then
    case when u.allowed is false then null
      when f.amount_basis=$2->>'amountBasis' then cf.metric_amount-coalesce(u.amount,0)
      when coalesce(u.amount,0)=0 then cf.metric_amount
      when cf.source_amount=u.amount then 0 else null end
    else f.metric_amount end effective_amount,
   case when f.measure_kind='order_commitment' then
    (select array_agg(distinct x order by x) from unnest(cf.fact_ids||coalesce(u.fact_ids,'{}'::uuid[])) x)
    else array[f.id] end contributing_ids,
   case when f.measure_kind='order_commitment' and (cardinality(cf.fact_ids)>1 or coalesce(u.amount,0)<>0) then null
    when f.amount_basis=$2->>'amountBasis' or f.amount_basis='cash' then coalesce(a.unallocated,0)
    when coalesce(a.unallocated,0)=0 then 0 else null end unallocated_amount,
   case when f.measure_kind in ('cash_settlement','cash_refund') then f.amount_minor-coalesce(a.financial,0) else 0 end unmatched_amount
  from facts f cross join lineage_by_fact rights
  left join public.inventory_items i on i.id=f.inventory_item_id and i.organization_id=$1
  left join public.rooms r on r.id=i.room_id and r.organization_id=$1
  left join allocations a on a.spend_event_id=f.id
  left join commitment_family cf on cf.root_id=f.id
  left join used_commitments u on u.related_event_id=f.id
  where f.effective_date>=($2->>'start')::date and f.effective_date<($2->>'end')::date
   and (($2->>'dateBasis'='purchase_business_date' and f.measure_kind in ('verified_purchase','supplier_credit'))
    or ($2->>'dateBasis'='payment_settlement_at' and f.measure_kind in ('cash_settlement','cash_refund'))
    or ($2->>'dateBasis'='commitment_at' and f.measure_kind='order_commitment' and f.original_event_id is null))
   and ($2#>'{filters,roomIds}'='null'::jsonb or i.room_id::text in (select jsonb_array_elements_text($2#>'{filters,roomIds}')))
   and ($2#>'{filters,buildingIds}'='null'::jsonb or r.location_id::text in (select jsonb_array_elements_text($2#>'{filters,buildingIds}')))
   and ($2#>'{filters,productIds}'='null'::jsonb or f.canonical_item_id::text in (select jsonb_array_elements_text($2#>'{filters,productIds}')))
   and ($2#>>'{filters,supplier}' is null or lower(btrim(f.vendor_name))=lower(btrim($2#>>'{filters,supplier}')))
   and ($2#>>'{filters,category}' is null or f.category=$2#>>'{filters,category}')
   and ($2#>>'{filters,currency}' is null or f.currency=$2#>>'{filters,currency}')
   and ($2#>>'{filters,buyerScope}'='all'
    or ($2#>>'{filters,buyerScope}'='team' and f.buyer_user_id is null)
    or ($2#>>'{filters,buyerScope}'='buyer' and f.buyer_user_id=($2#>>'{filters,buyerId}')::uuid))
 ) select s.id,jsonb_build_object(
  'id',s.id,'claimId',s.claim_id,'contributingFactIds',s.contributing_ids,'measureKind',s.measure_kind,
  'amountMinor',s.effective_amount::text,'sourceAmountMinor',s.amount_minor::text,'currency',s.currency,'exponent',s.currency_exponent,
  'sourceAmountBasis',s.amount_basis,'businessDate',s.business_date::text,'effectiveDate',s.effective_date::text,
  'occurredAt',s.source_occurred_at,'datePrecision',case when $2->>'dateBasis'<>'purchase_business_date' and s.source_occurred_at is not null then 'instant' else 'date' end,
  'originalEventId',s.original_event_id,'productId',s.canonical_item_id,'inventoryItemId',s.inventory_item_id,
  'itemName',coalesce(s.item_name,s.current_name),'roomId',s.room_id,'buildingId',s.location_id,
  'supplier',nullif(lower(btrim(s.vendor_name)),''),'category',nullif(s.category,''),'buyerId',s.buyer_user_id,
  'quantity',s.exact_quantity,'unit',s.tracking_unit,'unallocatedMinor',s.unallocated_amount::text,'unmatchedMinor',s.unmatched_amount::text
 ),s.lineage_allowed,s.ingested_at from selected s
$scope$ using p_org,p_request;
end $$;
-- CREATE OR REPLACE retains the existing private ACL; public readers still
-- authenticate and validate every scope before reaching this helper.
commit;
