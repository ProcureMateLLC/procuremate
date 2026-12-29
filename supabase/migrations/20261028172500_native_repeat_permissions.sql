-- PM-664: current source permissions and explicit native recommendation consent.
-- Existing evidence flag and audit log only; no financial or stock writes.
begin;
create function public.purchase_personalization_source_allowed_v1(p_evidence uuid,p_org uuid) returns boolean
language plpgsql stable security definer set search_path='' as $$
declare e public.purchase_evidence; claim public.purchase_source_claims; source_id uuid; c public.source_connections;
begin
 select * into e from public.purchase_evidence where id=p_evidence and organization_id=p_org;
 if not found or not e.own_analytics then return false; end if;
 select * into strict claim from public.purchase_source_claims where id=e.claim_id and organization_id=p_org;
 -- An unbound native source must never masquerade as a manual upload.
 if exists(select 1 from public.invoices i where i.id=e.invoice_id and i.organization_id=p_org
    and i.file_url like 'org/%/source/%')
  and not exists(select 1 from public.source_document_parts p where p.review_id=e.invoice_id and p.organization_id=p_org) then
  return false;
 end if;
 if claim.provider<>'manual' and claim.source_connection_id is null then return false; end if;
 for source_id in
  select claim.source_connection_id where claim.source_connection_id is not null
  union
  select p.connection_id from public.source_document_parts p where p.review_id=e.invoice_id and p.organization_id=p_org
  union
  -- File posting binds its committed P05 receipt, not a caller-supplied namespace.
  select i.connection_id from public.source_intake i
   cross join lateral jsonb_each(coalesce(i.receipt,'{}'::jsonb)) receipt
   where i.organization_id=p_org and receipt.value#>>'{purchase,evidenceId}'=e.id::text
 loop
  select * into c from public.source_connections where id=source_id and organization_id=p_org;
  if not found or c.purpose<>'purchasing' or not c.own_analytics or not c.own_personalization
   or c.status not in ('active','paused','needs_reauth')
   or not exists(select 1 from public.users u join public.organizations o on o.id=u.organization_id
     join public.role_capabilities rc on rc.role=u.role and rc.capability='invoice.confirm' and rc.granted
     where u.id=c.operator_id and u.organization_id=p_org and u.removed_at is null and o.deleted_at is null
       and u.role in ('owner','manager')) then return false; end if;
 end loop;
 return true;
end $$;
revoke all on function public.purchase_personalization_source_allowed_v1(uuid,uuid) from public,anon,authenticated,service_role;

create function public.set_purchase_review_personalization_v1(p_review uuid,p_enabled boolean,p_expected boolean) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_org uuid:=public.current_organization_id(); r public.invoice_capture_reviews; e public.purchase_evidence; u public.users;
begin
 perform public.invoice_capture_assert_access_v1();
 if p_enabled is null or p_expected is null then raise exception 'invalid: Explicit recommendation permission required' using errcode='22023'; end if;
 perform pg_advisory_xact_lock(hashtextextended(v_org::text||':purchase-review',0));
 select * into r from public.invoice_capture_reviews where id=p_review and organization_id=v_org for update;
 if not found or r.state<>'confirmed' then raise exception 'forbidden: Confirmed purchase evidence unavailable' using errcode='42501'; end if;
 select * into e from public.purchase_evidence where id=(r.result#>>'{purchase,evidenceId}')::uuid
   and organization_id=v_org and invoice_id=r.id for update;
 if not found or not exists(select 1 from public.spend_events s where s.organization_id=v_org and s.claim_id=e.claim_id
    and s.verification_state='verified' and s.measure_kind in ('verified_purchase','supplier_credit')) then
  raise exception 'forbidden: Confirmed purchase evidence unavailable' using errcode='42501'; end if;
 -- Check current source authorization even on a retry. Withdrawal remains possible.
 if p_enabled and not public.purchase_personalization_source_allowed_v1(e.id,v_org) then
  raise exception 'forbidden: Current source recommendation rights required' using errcode='42501'; end if;
 if e.own_personalization=p_enabled then return public.invoice_capture_json_v2(r); end if;
 if e.own_personalization<>p_expected then raise exception 'conflict: Recommendation permission changed; reload the review' using errcode='40001'; end if;
 update public.purchase_evidence set own_personalization=p_enabled where id=e.id and organization_id=v_org;
 select * into strict u from public.users where id=auth.uid() and organization_id=v_org;
 insert into public.audit_log(organization_id,actor_user_id,actor_email,actor_role,action,target_type,target_id,source,metadata)
 values(v_org,u.id,u.email,u.role,'update','purchase_personalization',e.id::text,'manual',
  jsonb_build_object('contract','repeat-purchases-v1','reviewId',r.id,'before',e.own_personalization,'after',p_enabled));
 return public.invoice_capture_json_v2(r);
end $$;
revoke all on function public.set_purchase_review_personalization_v1(uuid,boolean,boolean) from public,anon,authenticated,service_role;
grant execute on function public.set_purchase_review_personalization_v1(uuid,boolean,boolean) to authenticated;

create or replace function public.load_repeat_purchases_v1(p_org uuid,p_request jsonb) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare v_validated jsonb; v_facts jsonb; v_preferences jsonb;
begin
 -- C04 authenticates the tenant and validates every requested scope.
 v_validated:=public.load_spend_metrics_v1(p_org,p_request);
 if p_request->>'dateBasis' is distinct from 'purchase_business_date' or p_request->>'amountBasis' is distinct from 'gross'
  or p_request->>'cursor' is not null then
  raise exception using errcode='22023',message='invalid: Repeat purchase scope'; end if;
 with recursive rows as materialized (
  select * from public.spend_metric_rows_v1(p_org,p_request)
 ), facts as (
  select s.id,s.original_event_id,(coalesce(e.own_personalization,false) and public.purchase_personalization_source_allowed_v1(e.id,p_org)) allowed
  from public.spend_events s left join public.purchase_source_claims c on c.id=s.claim_id and c.organization_id=p_org
  left join public.purchase_evidence e on e.id=(c.receipt->>'evidenceId')::uuid and e.claim_id=c.id and e.organization_id=p_org
  where s.organization_id=p_org and s.verification_state='verified'
 ), ancestry as (
  select f.id root_id,f.id from facts f where f.original_event_id is null
  union all select a.root_id,f.id from ancestry a join facts f on f.original_event_id=a.id
 ), allowed_roots as (
  -- A scoped profile must not forget an out-of-scope or restricted correction.
  select a.root_id,bool_and(f.allowed and coalesce(r.eligible,false)) allowed
  from ancestry a join facts f on f.id=a.id left join rows r on r.id=f.id group by a.root_id
 ), rights as (
  select a.id,r.allowed from ancestry a join allowed_roots r on r.root_id=a.root_id
 ) select coalesce(jsonb_agg(r.value order by r.id),'[]') into v_facts
 from rows r join rights on rights.id=r.id and rights.allowed
 where r.eligible and (r.value->>'originalEventId' is not null or exists(select 1 from public.inventory_items i where i.id=(r.value->>'inventoryItemId')::uuid
  and i.organization_id=p_org and i.removed_at is null and i.canonical_item_id=(r.value->>'productId')::uuid));
 select coalesce(jsonb_agg(jsonb_build_object('productId',product_id,'preference',preference) order by product_id),'[]')
 into v_preferences from public.repeat_purchase_preferences where organization_id=p_org and user_id=auth.uid()
  and product_id::text in (select f->>'productId' from jsonb_array_elements(v_facts) f);
 return jsonb_build_object('version','repeat-purchases-v1','organizationId',p_org,'facts',v_facts,'preferences',v_preferences);
end $$;

create or replace function public.invoice_capture_json_v2(r public.invoice_capture_reviews) returns jsonb
language sql stable set search_path='' as $$
 select jsonb_build_object('id',r.id,'revision',r.revision,'state',r.state,'sourcePath',r.source_path,'sourceHash',r.source_hash,
 'original',r.original_document,'document',r.document,'choices',r.choices,'checkedSource',r.checked_source,
 'paymentEvidenceChecked',r.payment_evidence_checked,'purpose',r.purpose,
 'sourceKind',(select p.evidence_kind from public.source_document_parts p where p.review_id=r.id and p.organization_id=r.organization_id order by p.id limit 1),
 'personalization',(select jsonb_build_object('enabled',e.own_personalization,
   'available',public.purchase_personalization_source_allowed_v1(e.id,r.organization_id))
  from public.purchase_evidence e where r.state='confirmed' and e.id=(r.result#>>'{purchase,evidenceId}')::uuid
   and e.organization_id=r.organization_id and e.invoice_id=r.id
   and exists(select 1 from public.spend_events s where s.organization_id=r.organization_id and s.claim_id=e.claim_id
    and s.verification_state='verified' and s.measure_kind in ('verified_purchase','supplier_credit'))),
 'result',r.result,'updatedAt',r.updated_at)
$$;

create or replace function public.write_invoice_capture_v1(p_input jsonb) returns jsonb
language sql security definer set search_path='' as $$
 with saved as materialized (select public.write_invoice_capture_v2(p_input) receipt)
 select jsonb_set(receipt-'purpose'-'sourceKind'-'personalization','{choices}',
   (select coalesce(jsonb_agg(case when jsonb_typeof(c)='object' then c-'refundAllocations'-'refundUnallocatedAmount' else c end order by ordinal),'[]'::jsonb)
    from jsonb_array_elements(receipt->'choices') with ordinality as choices(c,ordinal)))
 from saved
$$;
notify pgrst, 'reload schema';
commit;
