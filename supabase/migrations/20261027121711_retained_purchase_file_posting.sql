-- PM-663's first real consumer: PM-667 retained-file review and protected posting.
-- Existing import_purchase_record_v1 remains denied to ALL application roles.
alter table public.source_intake add column review_document jsonb;

create function public.retain_purchase_file_v1(p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_connection uuid; v_file uuid; v_hash text; v_revision text;
begin
  perform public.invoice_capture_assert_access_v1();
  if jsonb_typeof(p_input) is distinct from 'object' or p_input - array['format','content','mapping','namespace','sourceRights','ownPersonalization'] <> '{}'::jsonb
    or p_input->'sourceRights' is distinct from 'true'::jsonb or jsonb_typeof(p_input->'ownPersonalization') is distinct from 'boolean'
    or coalesce(p_input->>'namespace' !~ '^[a-z0-9][a-z0-9_-]{0,63}$',true)
    or coalesce(p_input->>'format' not in ('csv','json'),true)
    or jsonb_typeof(p_input->'content') is distinct from 'string' or octet_length(p_input->>'content') not between 1 and 262144
    or jsonb_typeof(p_input->'mapping') is distinct from 'object' or octet_length((p_input->'mapping')::text)>4096 then
    raise exception 'invalid: Bounded retained file and explicit source rights required' using errcode='22023';
  end if;
  v_connection:=public.source_connection_create_v1(jsonb_build_object('provider','file','purpose','purchasing','accountKey',p_input->>'namespace',
    'consent',jsonb_build_object('version','purchase-file-rights-v1','retainOriginal',true),
    'ownAnalytics',true,'ownPersonalization',p_input->'ownPersonalization'));
  perform 1 from public.source_connections where id=v_connection for update;
  v_hash:=encode(extensions.digest(convert_to(p_input->>'content','UTF8'),'sha256'),'hex');
  v_revision:=encode(extensions.digest(convert_to((p_input->'mapping')::text,'UTF8'),'sha256'),'hex');
  v_file:=public.source_accept_object_v1(v_connection,jsonb_build_object('objectId','file:'||auth.uid()||':'||v_hash,
    'revision',v_revision,'deliveryId','file:'||auth.uid()||':'||v_hash||':'||v_revision,'effectiveAt',null,
    'payload',jsonb_build_object('format',p_input->>'format','content',p_input->>'content','mapping',p_input->'mapping',
      'namespace',p_input->>'namespace','uploadedBy',auth.uid(),'fileHash',v_hash)));
  return jsonb_build_object('version',1,'fileId',v_file,'connectionId',v_connection,'hash',v_hash);
end $$;
revoke all on function public.retain_purchase_file_v1(jsonb) from public,anon,authenticated,service_role;
grant execute on function public.retain_purchase_file_v1(jsonb) to authenticated;

create function public.read_purchase_file_v1(p_file uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare i public.source_intake; c public.source_connections;
begin
  perform public.invoice_capture_assert_access_v1();
  select * into i from public.source_intake where id=p_file and organization_id=public.current_organization_id();
  if not found then raise exception 'forbidden: Retained file unavailable' using errcode='42501'; end if;
  c:=public.source_assert_operator_v1(i.connection_id);
  if c.provider<>'file' or c.status<>'active' or not c.own_analytics or i.payload->>'uploadedBy' is distinct from auth.uid()::text then
    raise exception 'forbidden: Retained file unavailable' using errcode='42501';
  end if;
  return jsonb_build_object('version',1,'fileId',i.id,'connectionId',c.id,'organizationId',c.organization_id,'userId',auth.uid(),
    'content',i.payload->>'content','format',i.payload->>'format','mapping',i.payload->'mapping','namespace',i.payload->>'namespace',
    'hash',i.payload->>'fileHash','ownAnalytics',c.own_analytics,'ownPersonalization',c.own_personalization,
    'state',i.state,'document',i.review_document,'receipts',coalesce(i.receipt,'{}'::jsonb));
end $$;
revoke all on function public.read_purchase_file_v1(uuid) from public,anon,authenticated,service_role;
grant execute on function public.read_purchase_file_v1(uuid) to authenticated;

create function public.claim_purchase_file_v1(p_connection uuid,p_token uuid,p_file uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare c public.source_connections; i public.source_intake;
begin
  c:=public.source_assert_worker_v1(p_connection,p_token);
  if c.provider<>'file' or c.status<>'active' then raise exception 'forbidden: Retained file unavailable' using errcode='42501'; end if;
  select * into i from public.source_intake where id=p_file and connection_id=c.id for update;
  if not found or not exists(select 1 from public.users u join public.role_capabilities rc on rc.role=u.role and rc.capability='invoice.confirm' and rc.granted
    where u.id::text=i.payload->>'uploadedBy' and u.organization_id=c.organization_id and u.role in ('owner','manager')) then
    raise exception 'forbidden: Retained file unavailable' using errcode='42501';
  end if;
  if i.review_document is not null then return jsonb_build_object('fileId',i.id,'payload',i.payload,'document',i.review_document); end if;
  if i.state='failed' or i.attempts>=5 or (i.state='processing' and i.lease_until>clock_timestamp() and i.lease_token is distinct from p_token)
    or (i.state='pending' and i.retry_at>clock_timestamp()) then
    raise exception 'conflict: Retained file needs recovery' using errcode='23505';
  end if;
  update public.source_intake set state='processing',attempts=attempts+1,lease_token=p_token,lease_until=c.lease_until where id=i.id;
  return jsonb_build_object('fileId',i.id,'payload',i.payload,'document',null);
end $$;
revoke all on function public.claim_purchase_file_v1(uuid,uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function public.claim_purchase_file_v1(uuid,uuid,uuid) to service_role;

create function public.stage_purchase_file_v1(p_connection uuid,p_token uuid,p_file uuid,p_hash text,p_document jsonb) returns void
language plpgsql security definer set search_path='' as $$
declare c public.source_connections; i public.source_intake;
begin
  c:=public.source_assert_worker_v1(p_connection,p_token);
  if c.provider<>'file' or c.status<>'active' then raise exception 'forbidden: Retained file unavailable' using errcode='42501'; end if;
  select * into i from public.source_intake where id=p_file and connection_id=c.id for update;
  if not found or i.payload->>'fileHash' is distinct from p_hash
    or not exists(select 1 from public.users u join public.role_capabilities rc on rc.role=u.role and rc.capability='invoice.confirm' and rc.granted
      where u.id::text=i.payload->>'uploadedBy' and u.organization_id=c.organization_id and u.role in ('owner','manager')) then
    raise exception 'forbidden: Retained file unavailable' using errcode='42501';
  end if;
  if i.review_document is not null then
    if i.review_document is distinct from p_document then raise exception 'conflict: Retained review changed' using errcode='23505'; end if;
    return;
  end if;
  if i.state<>'processing' or i.lease_token is distinct from p_token or i.lease_until<=clock_timestamp() then
    raise exception 'conflict: Source claim expired' using errcode='23505';
  end if;
  if jsonb_typeof(p_document) is distinct from 'object' or p_document->'ready' is distinct from 'true'::jsonb
    or jsonb_typeof(p_document->'records') is distinct from 'array' or jsonb_array_length(p_document->'records') not between 1 and 500
    or octet_length(p_document::text)>1048576
    or exists(select 1 from jsonb_array_elements(p_document->'records') r where coalesce(length(r->>'id') not between 1 and 150,true))
    or (select count(distinct r->>'id') from jsonb_array_elements(p_document->'records') r)<>jsonb_array_length(p_document->'records') then
    raise exception 'invalid: Reviewed financial records required' using errcode='22023';
  end if;
  update public.source_intake set review_document=p_document,state='review',lease_token=null,lease_until=null,last_error_code=null where id=i.id;
  update public.source_connections set last_success_at=clock_timestamp(),last_error_code=null,updated_at=clock_timestamp() where id=c.id;
end $$;
revoke all on function public.stage_purchase_file_v1(uuid,uuid,uuid,text,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.stage_purchase_file_v1(uuid,uuid,uuid,text,jsonb) to service_role;

-- No caller-supplied tenant, financial record, source rights, or namespace.
-- Live retained-file authorization, financial claim/effect, its outbox and this
-- processing receipt commit in ONE transaction; a lost response safely replays.
create function public.confirm_purchase_file_record_v1(p_file uuid,p_hash text,p_record_id text,p_review jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare i public.source_intake; c public.source_connections; v_record jsonb; v_result jsonb; v_review jsonb; v_receipts jsonb;
begin
  perform public.invoice_capture_assert_access_v1();
  select * into i from public.source_intake where id=p_file and organization_id=public.current_organization_id();
  if not found then raise exception 'forbidden: Retained file unavailable' using errcode='42501'; end if;
  c:=public.source_assert_operator_v1(i.connection_id);
  select * into i from public.source_intake where id=p_file for update;
  if c.provider<>'file' or c.purpose<>'purchasing' or c.status<>'active' or not c.own_analytics
    or i.payload->>'uploadedBy' is distinct from auth.uid()::text or i.payload->>'fileHash' is distinct from p_hash
    or i.review_document is null or i.state not in ('review','complete') then
    raise exception 'forbidden: Retained file unavailable' using errcode='42501';
  end if;
  if jsonb_typeof(p_review) is distinct from 'object' or p_review - array['distinctPurchase','linkClaimId','originalEventId','paymentTargetId'] <> '{}'::jsonb
    or jsonb_typeof(p_review->'distinctPurchase') is distinct from 'boolean' then
    raise exception 'invalid: Explicit purchase review required' using errcode='22023';
  end if;
  select r into v_record from jsonb_array_elements(i.review_document->'records') r where r->>'id'=p_record_id;
  if v_record is null then raise exception 'forbidden: Retained financial record unavailable' using errcode='42501'; end if;
  v_result:=i.receipt->p_record_id;
  if v_result->>'state' in ('confirmed','linked') then return v_result; end if;
  v_review:=p_review||jsonb_build_object('ownPersonalization',c.own_personalization);
  v_result:=public.import_purchase_record_v1(jsonb_build_object('version','manual-purchase-import-v1','namespace',i.payload->>'namespace','record',v_record,'review',v_review));
  v_receipts:=coalesce(i.receipt,'{}'::jsonb)||jsonb_build_object(p_record_id,v_result);
  update public.source_intake set receipt=v_receipts,
    state=case when not exists(select 1 from jsonb_array_elements(i.review_document->'records') r
      where coalesce(v_receipts->(r->>'id')->>'state','pending') not in ('confirmed','linked')) then 'complete' else 'review' end,
    completed_at=case when not exists(select 1 from jsonb_array_elements(i.review_document->'records') r
      where coalesce(v_receipts->(r->>'id')->>'state','pending') not in ('confirmed','linked')) then clock_timestamp() else null end where id=i.id;
  return v_result;
end $$;
revoke all on function public.confirm_purchase_file_record_v1(uuid,text,text,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.confirm_purchase_file_record_v1(uuid,text,text,jsonb) to authenticated;
