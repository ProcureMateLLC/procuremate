-- PM-663 / PM-679: complete one-use Gmail state into the canonical source store.
-- Token exchange/profile verification remain server-only; no OAuth grant is
-- activated without an authenticated operator's consumed state receipt.
begin;
set local lock_timeout='3s';
alter table public.mailbox_oauth_states
  add column consumed_at timestamptz,
  add column binding_hash text,
  add column connection_id uuid references public.source_connections(id),
  add column connection_generation bigint;
comment on table public.mailbox_oauth_states is 'Ephemeral state/PKCE/consent and one-use source binding proof hashes. No provider tokens or message content. Direct access denied.';

create function public.consume_mailbox_oauth_v2(p_organization uuid,p_state_hash text,p_challenge text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare v_consent jsonb; v_proof text:=encode(extensions.gen_random_bytes(32),'hex');
begin
  if auth.role() is distinct from 'authenticated' or auth.uid() is null
    or public.current_organization_id() is distinct from p_organization
    or public.is_owner_or_manager() is not true or not public.role_has_capability(auth.uid(),'invoice.confirm') then
    raise exception 'forbidden: Mailbox operator unavailable' using errcode='42501';
  end if;
  update public.mailbox_oauth_states set consumed_at=clock_timestamp(),
    binding_hash=encode(extensions.digest(convert_to(v_proof,'UTF8'),'sha256'),'hex')
    where state_hash=p_state_hash and challenge=p_challenge and organization_id=p_organization
      and user_id=auth.uid() and expires_at>clock_timestamp() and consumed_at is null
    returning consent into v_consent;
  if v_consent is null then raise exception 'invalid: Mailbox authorization expired or used' using errcode='22023'; end if;
  return jsonb_build_object('consent',v_consent,'proof',v_proof);
end $$;
revoke all on function public.consume_mailbox_oauth_v2(uuid,text,text) from public,anon,authenticated,service_role;
grant execute on function public.consume_mailbox_oauth_v2(uuid,text,text) to authenticated;

-- A worker cannot choose a tenant or operator. Their identity and permissions
-- come from the operator's short-lived single-use authorization receipt.
create function public.gmail_assert_binding_v1(p_state_hash text,p_proof text)
returns public.mailbox_oauth_states language plpgsql security definer set search_path='' as $$
declare m public.mailbox_oauth_states;
begin
  if auth.role() is distinct from 'service_role' then raise exception 'forbidden: Mailbox worker required' using errcode='42501'; end if;
  select * into m from public.mailbox_oauth_states where state_hash=p_state_hash for update;
  if not found or m.consumed_at is null or m.expires_at<=clock_timestamp() or p_proof is null
    or m.binding_hash is distinct from encode(extensions.digest(convert_to(p_proof,'UTF8'),'sha256'),'hex')
    or not exists(select 1 from public.users u join public.organizations o on o.id=u.organization_id
      join public.role_capabilities rc on rc.role=u.role and rc.capability='invoice.confirm' and rc.granted
      where u.id=m.user_id and u.organization_id=m.organization_id and u.role in ('owner','manager')
        and u.removed_at is null and o.deleted_at is null) then
    raise exception 'forbidden: Mailbox authorization unavailable' using errcode='42501';
  end if;
  return m;
end $$;
revoke all on function public.gmail_assert_binding_v1(text,text) from public,anon,authenticated,service_role;

create function public.prepare_gmail_source_v1(p_state_hash text,p_proof text,p_mailbox text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare m public.mailbox_oauth_states; c public.source_connections;
begin
  m:=public.gmail_assert_binding_v1(p_state_hash,p_proof);
  if p_mailbox is null or p_mailbox<>lower(p_mailbox) or length(p_mailbox)>254 or p_mailbox!~'^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' then
    raise exception 'invalid: Verified mailbox required' using errcode='22023';
  end if;
  -- Serializes cross-tenant attempts before checking the unique Google grant.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_mailbox,679));
  if exists(select 1 from public.source_connections s where provider='gmail' and account_key=p_mailbox
    and organization_id<>m.organization_id and status<>'disconnected'
    and (status<>'pending' or exists(select 1 from public.source_credentials where connection_id=s.id)
      or exists(select 1 from public.mailbox_oauth_states where connection_id=s.id and binding_hash is not null and expires_at>clock_timestamp()))) then
    raise exception 'conflict: Mailbox grant already connected' using errcode='23505';
  end if;
  if m.connection_id is not null then
    select * into c from public.source_connections where id=m.connection_id for update;
    if c.account_key is distinct from p_mailbox or c.generation is distinct from m.connection_generation or c.status<>'pending' then
      raise exception 'conflict: Mailbox authorization changed' using errcode='23505';
    end if;
  else
    select * into c from public.source_connections where organization_id=m.organization_id and provider='gmail' and account_key=p_mailbox for update;
    if found then
      if c.status='revocation_pending' then raise exception 'conflict: Finish mailbox revocation before reconnecting' using errcode='23505'; end if;
      update public.source_connections set operator_id=m.user_id,consent=m.consent,own_analytics=true,own_personalization=false,
        status='pending',generation=generation+1,lease_token=null,lease_until=null,
        checkpoint=case when consent=m.consent and own_analytics then checkpoint else '{}'::jsonb end,
        checkpoint_version=checkpoint_version+1,last_error_code=null,updated_at=clock_timestamp()
        where id=c.id returning * into c;
    else
      insert into public.source_connections(organization_id,operator_id,provider,purpose,account_key,consent,own_analytics,own_personalization,status)
        values(m.organization_id,m.user_id,'gmail','purchasing',p_mailbox,m.consent,true,false,'pending') returning * into c;
    end if;
    update public.mailbox_oauth_states set connection_id=c.id,connection_generation=c.generation where state_hash=m.state_hash;
  end if;
  return jsonb_build_object('connectionId',c.id,'organizationId',c.organization_id,'generation',c.generation);
end $$;
revoke all on function public.prepare_gmail_source_v1(text,text,text) from public,anon,authenticated,service_role;
grant execute on function public.prepare_gmail_source_v1(text,text,text) to service_role;

create function public.complete_gmail_source_v1(p_state_hash text,p_proof text,p_connection uuid,p_generation bigint,p_history_id text,p_envelope jsonb)
returns void language plpgsql security definer set search_path='' as $$
declare m public.mailbox_oauth_states; c public.source_connections;
begin
  m:=public.gmail_assert_binding_v1(p_state_hash,p_proof);
  select * into c from public.source_connections where id=m.connection_id for update;
  if not found or c.id is distinct from p_connection or c.generation is distinct from p_generation
    or c.generation is distinct from m.connection_generation or c.operator_id<>m.user_id or c.organization_id<>m.organization_id
    or c.provider<>'gmail' or c.status<>'pending' or not c.own_analytics
    or p_history_id is null or p_history_id!~'^[0-9]{1,40}$' then
    raise exception 'forbidden: Mailbox authorization changed' using errcode='42501';
  end if;
  perform public.source_credential_validate_v1(p_envelope);
  insert into public.source_credentials(connection_id,envelope) values(c.id,p_envelope)
    on conflict(connection_id) do update set envelope=excluded.envelope,version=source_credentials.version+1,updated_at=clock_timestamp();
  update public.source_connections set status='active',generation=generation+1,
    checkpoint=case when checkpoint='{}'::jsonb then jsonb_build_object('version','gmail-source-v1','authorizedAt',floor(extract(epoch from m.created_at)*1000),
      'initialHistoryId',p_history_id,'sync',null) else checkpoint end,
    updated_at=clock_timestamp() where id=c.id;
  delete from public.mailbox_oauth_states where state_hash=m.state_hash;
end $$;
revoke all on function public.complete_gmail_source_v1(text,text,uuid,bigint,text,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.complete_gmail_source_v1(text,text,uuid,bigint,text,jsonb) to service_role;

-- Generic provider workers cannot activate Gmail without its OAuth receipt.
create or replace function public.source_credential_bind_v1(p_connection uuid,p_provider text,p_generation bigint,p_envelope jsonb) returns void
language plpgsql security definer set search_path='' as $$
declare c public.source_connections;
begin
  if auth.role() is distinct from 'service_role' or p_provider not in ('clover','square') then
    raise exception 'forbidden: Provider authorization required' using errcode='42501';
  end if;
  select * into c from public.source_connections where id=p_connection and provider=p_provider for update;
  if not found or c.generation is distinct from p_generation or c.status not in ('pending','needs_reauth') or not c.own_analytics
    or not exists(select 1 from public.users u join public.role_capabilities rc on rc.role=u.role and rc.capability='inventory.adjust' and rc.granted
      join public.organizations o on o.id=u.organization_id where u.id=c.operator_id and u.organization_id=c.organization_id
        and u.role in ('owner','manager') and u.removed_at is null and o.deleted_at is null) then
    raise exception 'forbidden: Source authorization expired' using errcode='42501';
  end if;
  perform public.source_credential_validate_v1(p_envelope);
  insert into public.source_credentials(connection_id,envelope) values(c.id,p_envelope)
    on conflict(connection_id) do update set envelope=excluded.envelope,version=source_credentials.version+1,updated_at=clock_timestamp();
  update public.source_connections set status='active',generation=generation+1,lease_token=null,lease_until=null,last_error_code=null,updated_at=clock_timestamp() where id=c.id;
end $$;

create function public.gmail_connections_v1() returns jsonb
language plpgsql security definer set search_path='' as $$
begin
  if auth.role() is distinct from 'authenticated' or public.is_owner_or_manager() is not true or not public.role_has_capability(auth.uid(),'invoice.confirm') then
    raise exception 'forbidden: Mailbox operator required' using errcode='42501';
  end if;
  return coalesce((select jsonb_agg(jsonb_build_object('connectionId',c.id,'organizationId',c.organization_id,
    'mailbox',c.account_key,'status',c.status,'consent',c.consent) order by c.created_at,c.id)
    from public.source_connections c where c.organization_id=public.current_organization_id() and c.provider='gmail'
      and c.consent->>'version'='gmail-consent-v1'),'[]'::jsonb);
end $$;
revoke all on function public.gmail_connections_v1() from public,anon,authenticated,service_role;
grant execute on function public.gmail_connections_v1() to authenticated;
commit;
