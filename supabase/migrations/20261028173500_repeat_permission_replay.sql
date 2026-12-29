-- PM-664: purpose changes reuse existing durable capture receipts.
-- Forward correction preserves every applied migration and blocks stale grant replay.
begin;
drop function public.set_purchase_review_personalization_v1(uuid,boolean,boolean);
create function public.set_purchase_review_personalization_v1(p_review uuid,p_enabled boolean,p_expected boolean,p_request uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_org uuid:=public.current_organization_id(); r public.invoice_capture_reviews; e public.purchase_evidence; u public.users; prior public.invoice_capture_write_receipts; v_hash text; v_response jsonb;
begin
 perform public.invoice_capture_assert_access_v1();
 if p_enabled is null or p_expected is null or p_request is null then raise exception 'invalid: Explicit recommendation permission required' using errcode='22023'; end if;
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
 v_hash:=encode(extensions.digest(jsonb_build_object('operation','personalization','enabled',p_enabled,'expected',p_expected)::text,'sha256'),'hex');
 select * into prior from public.invoice_capture_write_receipts where review_id=r.id and request_id=p_request;
 if found then
  if prior.input_hash<>v_hash then raise exception 'conflict: Retry input changed' using errcode='23505'; end if;
  -- Return current permission; replaying a prior grant never resurrects withdrawn use.
  return public.invoice_capture_json_v2(r);
 end if;
 if e.own_personalization<>p_enabled then
 if e.own_personalization<>p_expected then raise exception 'conflict: Recommendation permission changed; reload the review' using errcode='40001'; end if;
 update public.purchase_evidence set own_personalization=p_enabled where id=e.id and organization_id=v_org;
 select * into strict u from public.users where id=auth.uid() and organization_id=v_org;
 insert into public.audit_log(organization_id,actor_user_id,actor_email,actor_role,action,target_type,target_id,source,metadata)
 values(v_org,u.id,u.email,u.role,'update','purchase_personalization',e.id::text,'manual',
  jsonb_build_object('contract','repeat-purchases-v1','reviewId',r.id,'before',e.own_personalization,'after',p_enabled));
 end if;
 v_response:=public.invoice_capture_json_v2(r);
 insert into public.invoice_capture_write_receipts values(r.id,p_request,v_hash,v_response);
 return v_response;
end $$;
revoke all on function public.set_purchase_review_personalization_v1(uuid,boolean,boolean,uuid) from public,anon,authenticated,service_role;
grant execute on function public.set_purchase_review_personalization_v1(uuid,boolean,boolean,uuid) to authenticated;

notify pgrst, 'reload schema';
commit;
