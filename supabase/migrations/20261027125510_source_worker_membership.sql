-- PM-663: service workers must observe soft membership and tenant removal.
-- Revocation-only leases still operate after removal, so secrets can be revoked.
-- No role gains access; no schema or public input/output changes.
begin;
create or replace function public.source_assert_worker_v1(p_connection uuid,p_token uuid) returns public.source_connections
language plpgsql security definer set search_path='' as $$
declare c public.source_connections;
begin
  if auth.role() is distinct from 'service_role' then raise exception 'forbidden: Source worker required' using errcode='42501'; end if;
  select * into c from public.source_connections where id=p_connection for update;
  if not found or p_token is null or c.lease_token is distinct from p_token or c.lease_until is null or c.lease_until<=clock_timestamp()
    or c.status not in ('active','revocation_pending') or (c.status='active' and (not c.own_analytics or not exists(
      select 1 from public.users u join public.role_capabilities rc on rc.role=u.role
      and rc.capability=case when c.purpose='purchasing' then 'invoice.confirm' else 'inventory.adjust' end and rc.granted
      where u.id=c.operator_id and u.organization_id=c.organization_id and u.role in ('owner','manager') and u.removed_at is null
       and exists(select 1 from public.organizations o where o.id=c.organization_id and o.deleted_at is null)))) then
    raise exception 'forbidden: Source lease or authorization expired' using errcode='42501';
  end if;
  return c;
end $$;
create or replace function public.source_worker_lease_v1(p_connection uuid,p_provider text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare c public.source_connections; v_token uuid:=gen_random_uuid();
begin
  if auth.role() is distinct from 'service_role' then raise exception 'forbidden: Source worker required' using errcode='42501'; end if;
  select * into c from public.source_connections where id=p_connection and provider=p_provider for update;
  if not found or c.status not in ('active','revocation_pending') or (c.status='active' and (not c.own_analytics or not exists(
      select 1 from public.users u join public.role_capabilities rc on rc.role=u.role
      and rc.capability=case when c.purpose='purchasing' then 'invoice.confirm' else 'inventory.adjust' end and rc.granted
      where u.id=c.operator_id and u.organization_id=c.organization_id and u.role in ('owner','manager') and u.removed_at is null
       and exists(select 1 from public.organizations o where o.id=c.organization_id and o.deleted_at is null)))) then
    raise exception 'forbidden: Source unavailable' using errcode='42501';
  end if;
  if c.lease_until>clock_timestamp() then return null; end if;
  update public.source_intake set state='failed',last_error_code='retry_exhausted',lease_token=null,lease_until=null
    where connection_id=c.id and state='processing' and lease_until<=clock_timestamp() and attempts>=5;
  update public.source_connections set lease_token=v_token,lease_until=clock_timestamp()+interval '2 minutes' where id=c.id;
  return jsonb_build_object('connectionId',c.id,'organizationId',c.organization_id,'provider',c.provider,'accountKey',c.account_key,
    'token',v_token,'generation',c.generation,'status',c.status,'checkpoint',c.checkpoint,'checkpointVersion',c.checkpoint_version,'consent',c.consent);
end $$;
create or replace function public.source_credential_bind_v1(p_connection uuid,p_provider text,p_generation bigint,p_envelope jsonb) returns void
language plpgsql security definer set search_path='' as $$
declare c public.source_connections;
begin
  if auth.role() is distinct from 'service_role' then raise exception 'forbidden: Source worker required' using errcode='42501'; end if;
  select * into c from public.source_connections where id=p_connection and provider=p_provider and provider<>'file' for update;
  if not found or c.generation is distinct from p_generation or c.status not in ('pending','needs_reauth') or not c.own_analytics
    or not exists(select 1 from public.users u join public.role_capabilities rc on rc.role=u.role
      and rc.capability=case when c.purpose='purchasing' then 'invoice.confirm' else 'inventory.adjust' end and rc.granted
      where u.id=c.operator_id and u.organization_id=c.organization_id and u.role in ('owner','manager') and u.removed_at is null
       and exists(select 1 from public.organizations o where o.id=c.organization_id and o.deleted_at is null)) then
    raise exception 'forbidden: Source authorization expired' using errcode='42501';
  end if;
  perform public.source_credential_validate_v1(p_envelope);
  insert into public.source_credentials(connection_id,envelope) values(c.id,p_envelope)
    on conflict(connection_id) do update set envelope=excluded.envelope,version=source_credentials.version+1,updated_at=clock_timestamp();
  update public.source_connections set status='active',generation=generation+1,lease_token=null,lease_until=null,last_error_code=null,updated_at=clock_timestamp() where id=c.id;
end $$;
create or replace function public.claim_purchase_file_v1(p_connection uuid,p_token uuid,p_file uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare c public.source_connections; i public.source_intake;
begin
  c:=public.source_assert_worker_v1(p_connection,p_token);
  if c.provider<>'file' or c.status<>'active' then raise exception 'forbidden: Retained file unavailable' using errcode='42501'; end if;
  select * into i from public.source_intake where id=p_file and connection_id=c.id for update;
  if not found or not exists(select 1 from public.users u join public.role_capabilities rc on rc.role=u.role and rc.capability='invoice.confirm' and rc.granted
    where u.id::text=i.payload->>'uploadedBy' and u.organization_id=c.organization_id and u.role in ('owner','manager') and u.removed_at is null
       and exists(select 1 from public.organizations o where o.id=c.organization_id and o.deleted_at is null)) then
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
create or replace function public.stage_purchase_file_v1(p_connection uuid,p_token uuid,p_file uuid,p_hash text,p_document jsonb) returns void
language plpgsql security definer set search_path='' as $$
declare c public.source_connections; i public.source_intake;
begin
  c:=public.source_assert_worker_v1(p_connection,p_token);
  if c.provider<>'file' or c.status<>'active' then raise exception 'forbidden: Retained file unavailable' using errcode='42501'; end if;
  select * into i from public.source_intake where id=p_file and connection_id=c.id for update;
  if not found or i.payload->>'fileHash' is distinct from p_hash
    or not exists(select 1 from public.users u join public.role_capabilities rc on rc.role=u.role and rc.capability='invoice.confirm' and rc.granted
      where u.id::text=i.payload->>'uploadedBy' and u.organization_id=c.organization_id and u.role in ('owner','manager') and u.removed_at is null
       and exists(select 1 from public.organizations o where o.id=c.organization_id and o.deleted_at is null)) then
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
commit;
