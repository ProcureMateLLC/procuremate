-- PM656: search/display the actual persisted original order reference.
-- Do not alter economic matching identities or fabricate a provider reference.
begin;
create or replace function public.load_purchase_review_targets_v1(p_review uuid,p_kind text default null,p_query text default '',p_after uuid default null,p_ids uuid[] default '{}') returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare v_org uuid:=public.current_organization_id(); rows jsonb; next_id uuid;
begin
 perform public.invoice_capture_assert_access_v1();
 if not exists(select 1 from public.invoice_capture_reviews where id=p_review and organization_id=v_org) then
  raise exception 'forbidden: Review unavailable' using errcode='42501'; end if;
 if coalesce(length(p_query),101)>100 or coalesce(cardinality(p_ids),1001)>1000
  or (p_kind is not null and p_kind not in ('verified_purchase','cash_settlement','order_commitment'))
  or (cardinality(p_ids)=0 and p_kind is null) then raise exception 'invalid: Bounded financial search required' using errcode='22023'; end if;
 if cardinality(p_ids)>0 and exists(select 1 from unnest(p_ids) requested where not exists(
  select 1 from public.spend_events e where e.id=requested and e.organization_id=v_org and e.verification_state='verified' and e.vendor_name is not null
   and e.original_event_id is null and e.amount_minor>0 and e.measure_kind in ('verified_purchase','cash_settlement','order_commitment'))) then
  raise exception 'forbidden: Original financial fact unavailable' using errcode='42501'; end if;
 with selected as (
  select e.*,coalesce(c.match_identity->>'reference',recorded.reference) reference from public.spend_events e
   join public.purchase_source_claims c on c.id=e.claim_id and c.organization_id=e.organization_id
   left join lateral (
     select r.review_input#>>'{command,identity,reference}' reference
     from public.purchase_evidence pe join public.invoice_purchase_reviews r
       on r.invoice_id=pe.invoice_id and r.organization_id=pe.organization_id
     where pe.organization_id=v_org and pe.claim_id=e.claim_id and pe.document_type='other'
       and e.measure_kind='order_commitment' and c.match_identity is null and r.state='confirmed'
       and r.review_input#>>'{command,purchase,facts,0,measureKind}'='order_commitment'
     order by r.reviewed_at,r.invoice_id limit 1
   ) recorded on true
   where e.organization_id=v_org and e.verification_state='verified' and e.vendor_name is not null and e.original_event_id is null and e.amount_minor>0
    and e.measure_kind in ('verified_purchase','cash_settlement','order_commitment')
    and ((cardinality(p_ids)>0 and e.id=any(p_ids)) or (cardinality(p_ids)=0 and e.measure_kind=p_kind
      and (p_after is null or e.id>p_after) and (p_query='' or strpos(lower(concat_ws(' ',e.vendor_name,e.item_name,coalesce(c.match_identity->>'reference',recorded.reference))),lower(p_query))>0)))
   order by e.id limit case when cardinality(p_ids)>0 then 1000 else 51 end
 ) select coalesce(jsonb_agg(jsonb_build_object('id',e.id,'measureKind',e.measure_kind,'amountMinor',e.amount_minor::text,
   'currency',e.currency,'exponent',e.currency_exponent,'supplier',e.vendor_name,'reference',e.reference,'businessDate',e.business_date,
   'inventoryItemId',e.inventory_item_id,'canonicalItemId',(select i.canonical_item_id from public.inventory_items i where i.id=e.inventory_item_id and i.organization_id=v_org),'itemName',e.item_name,'category',e.category,'unit',e.tracking_unit,'buyerUserId',e.buyer_user_id,
   'allocations',(select coalesce(jsonb_agg(jsonb_build_object('targetEventId',a.related_event_id,'amountMinor',a.amount_minor::text) order by a.id),'[]')
     from public.spend_evidence_allocations a where a.organization_id=v_org and a.spend_event_id=e.id and a.allocation_basis='financial_fact')) order by e.id),'[]') into rows from selected e;
 if cardinality(p_ids)=0 and jsonb_array_length(rows)>50 then next_id:=(rows->49->>'id')::uuid; rows:=rows-50; end if;
 return jsonb_build_object('targets',rows,'next',next_id);
end $$;
commit;
