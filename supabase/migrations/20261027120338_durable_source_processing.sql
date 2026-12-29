-- PM-663 / C01,C06,C11,C13. Durable intake on the existing Postgres boundary.
-- No provider connection, dispatch, stock effect, or financial fact is enabled by
-- this migration. Consumer transactions own effects and attach their receipt.
create table public.source_connections (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  operator_id uuid not null references public.users(id),
  provider text not null check (provider in ('file','gmail','clover','square')),
  purpose text not null check (purpose in ('purchasing','pos')),
  account_key text not null check (length(account_key) between 1 and 300),
  consent jsonb not null check (jsonb_typeof(consent)='object'),
  own_analytics boolean not null,
  own_personalization boolean not null default false,
  status text not null check (status in ('pending','active','paused','needs_reauth','revocation_pending','disconnected')),
  generation bigint not null default 1,
  checkpoint jsonb not null default '{}',
  checkpoint_version bigint not null default 0,
  lease_token uuid,
  lease_until timestamptz,
  last_success_at timestamptz,
  source_effective_at timestamptz,
  last_error_code text check (last_error_code in ('provider_unavailable','invalid_source','needs_reauth','retry_exhausted','revocation_failed')),
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  unique(organization_id,provider,purpose,account_key),
  unique(id,organization_id),
  check ((provider in ('file','gmail') and purpose='purchasing') or (provider in ('clover','square') and purpose='pos'))
);
create table public.source_intake (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  connection_id uuid not null,
  object_id text not null check (length(object_id) between 1 and 300),
  revision text not null check (length(revision) between 1 and 150),
  effective_at timestamptz,
  payload jsonb not null check (octet_length(payload::text)<=524288),
  payload_hash text not null,
  state text not null default 'pending' check (state in ('pending','processing','review','complete','failed')),
  attempts integer not null default 0 check (attempts between 0 and 5),
  retry_at timestamptz not null default clock_timestamp(),
  lease_token uuid,
  lease_until timestamptz,
  receipt jsonb,
  last_error_code text check (last_error_code in ('provider_unavailable','invalid_source','retry_exhausted')),
  received_at timestamptz not null default clock_timestamp(),
  completed_at timestamptz,
  foreign key(connection_id,organization_id) references public.source_connections(id,organization_id),
  unique(connection_id,object_id,revision),
  unique(id,connection_id)
);
create index source_intake_ready on public.source_intake(connection_id,retry_at,received_at) where state in ('pending','processing');
create table public.source_deliveries (
  connection_id uuid not null references public.source_connections(id),
  delivery_id text not null check (length(delivery_id) between 1 and 300),
  intake_id uuid not null,
  received_at timestamptz not null default clock_timestamp(),
  primary key(connection_id,delivery_id),
  foreign key(intake_id,connection_id) references public.source_intake(id,connection_id)
);
-- Only ciphertext belongs here. Encryption keys live in server configuration,
-- never in this database, a provider payload, a log, or an authenticated read.
create table public.source_credentials (
  connection_id uuid primary key references public.source_connections(id),
  version bigint not null default 1,
  envelope jsonb not null,
  updated_at timestamptz not null default clock_timestamp()
);
create unique index source_gmail_grant_owner on public.source_connections(provider,account_key)
  where provider='gmail' and status in ('active','paused','needs_reauth','revocation_pending');
alter table public.source_connections enable row level security;
alter table public.source_intake enable row level security;
alter table public.source_deliveries enable row level security;
alter table public.source_credentials enable row level security;
revoke all on public.source_connections,public.source_intake,public.source_deliveries,public.source_credentials from public,anon,authenticated,service_role;

create function public.source_assert_operator_v1(p_connection uuid) returns public.source_connections
language plpgsql security definer set search_path='' as $$
declare c public.source_connections;
begin
  if auth.role() is distinct from 'authenticated' or auth.uid() is null or public.is_owner_or_manager() is not true then
    raise exception 'forbidden: Source permission required' using errcode='42501';
  end if;
  select * into c from public.source_connections where id=p_connection and organization_id=public.current_organization_id() for update;
  if not found or not public.role_has_capability(auth.uid(),case when c.purpose='purchasing' then 'invoice.confirm' else 'inventory.adjust' end) then
    raise exception 'forbidden: Source unavailable' using errcode='42501';
  end if;
  return c;
end $$;
revoke all on function public.source_assert_operator_v1(uuid) from public,anon,authenticated,service_role;

create function public.source_connection_create_v1(p_input jsonb) returns uuid
language plpgsql security definer set search_path='' as $$
declare v_id uuid; v_provider text:=p_input->>'provider'; v_purpose text:=p_input->>'purpose'; v_key text:=p_input->>'accountKey';
begin
  if auth.role() is distinct from 'authenticated' or auth.uid() is null or public.is_owner_or_manager() is not true then
    raise exception 'forbidden: Source permission required' using errcode='42501';
  end if;
  if not public.role_has_capability(auth.uid(),case when v_purpose='purchasing' then 'invoice.confirm' else 'inventory.adjust' end) then
    raise exception 'forbidden: Source permission required' using errcode='42501';
  end if;
  if jsonb_typeof(p_input) is distinct from 'object' or p_input - array['provider','purpose','accountKey','consent','ownAnalytics','ownPersonalization'] <> '{}'::jsonb
     or coalesce(v_provider not in ('file','gmail','clover','square'),true)
     or coalesce(v_purpose not in ('purchasing','pos'),true) or coalesce(length(v_key) not between 1 and 300,true)
     or p_input->'ownAnalytics' is distinct from 'true'::jsonb
     or jsonb_typeof(p_input->'ownPersonalization') is distinct from 'boolean'
     or jsonb_typeof(p_input->'consent') is distinct from 'object' then
    raise exception 'invalid: Explicit source rights required' using errcode='22023';
  end if;
  insert into public.source_connections(organization_id,operator_id,provider,purpose,account_key,consent,own_analytics,own_personalization,status)
    values(public.current_organization_id(),auth.uid(),v_provider,v_purpose,v_key,p_input->'consent',true,(p_input->>'ownPersonalization')::boolean,
      case when v_provider='file' then 'active' else 'pending' end)
    on conflict(organization_id,provider,purpose,account_key) do nothing returning id into v_id;
  if v_id is null then
    select id into v_id from public.source_connections where organization_id=public.current_organization_id() and provider=v_provider and purpose=v_purpose and account_key=v_key
      and consent=p_input->'consent' and own_analytics and own_personalization=(p_input->>'ownPersonalization')::boolean and status in ('active','pending');
    if v_id is null then raise exception 'conflict: Review existing source consent or connection state' using errcode='23505'; end if;
  end if;
  return v_id;
end $$;
revoke all on function public.source_connection_create_v1(jsonb) from public,anon,authenticated,service_role;
grant execute on function public.source_connection_create_v1(jsonb) to authenticated;

create function public.source_control_v1(p_connection uuid,p_action text) returns void
language plpgsql security definer set search_path='' as $$
declare c public.source_connections;
begin
  c:=public.source_assert_operator_v1(p_connection);
  if p_action not in ('pause','resume','disconnect','retry') or p_action is null then
    raise exception 'invalid: Source action required' using errcode='22023';
  end if;
  if p_action='resume' and (c.status<>'paused' or not c.own_analytics) then
    raise exception 'conflict: Source authorization required' using errcode='23505';
  end if;
  if p_action='retry' then
    if c.status<>'active' or not c.own_analytics then raise exception 'conflict: Source is inactive' using errcode='23505'; end if;
    update public.source_intake set state='pending',attempts=0,retry_at=clock_timestamp(),last_error_code=null where connection_id=c.id and state='failed';
  else
    update public.source_connections set status=case p_action
      when 'pause' then case when status='active' then 'paused' else status end
      when 'resume' then 'active'
      else case when exists(select 1 from public.source_credentials where connection_id=c.id) then 'revocation_pending' else 'disconnected' end end,
      own_analytics=case when p_action='disconnect' then false else own_analytics end,
      own_personalization=case when p_action='disconnect' then false else own_personalization end,
      generation=generation+1,lease_token=null,lease_until=null,updated_at=clock_timestamp() where id=c.id;
  end if;
end $$;
revoke all on function public.source_control_v1(uuid,text) from public,anon,authenticated,service_role;
grant execute on function public.source_control_v1(uuid,text) to authenticated;

create function public.source_assert_worker_v1(p_connection uuid,p_token uuid) returns public.source_connections
language plpgsql security definer set search_path='' as $$
declare c public.source_connections;
begin
  if auth.role() is distinct from 'service_role' then raise exception 'forbidden: Source worker required' using errcode='42501'; end if;
  select * into c from public.source_connections where id=p_connection for update;
  if not found or p_token is null or c.lease_token is distinct from p_token or c.lease_until<=clock_timestamp()
     or c.status not in ('active','revocation_pending') or (c.status='active' and not c.own_analytics)
     or not exists(select 1 from public.users u join public.role_capabilities rc on rc.role=u.role
       and rc.capability=case when c.purpose='purchasing' then 'invoice.confirm' else 'inventory.adjust' end and rc.granted
       where u.id=c.operator_id and u.organization_id=c.organization_id and u.role in ('owner','manager')) then
    raise exception 'forbidden: Source lease or authorization expired' using errcode='42501';
  end if;
  return c;
end $$;
revoke all on function public.source_assert_worker_v1(uuid,uuid) from public,anon,authenticated,service_role;

create function public.source_worker_lease_v1(p_connection uuid,p_provider text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare c public.source_connections; v_token uuid:=gen_random_uuid();
begin
  if auth.role() is distinct from 'service_role' then raise exception 'forbidden: Source worker required' using errcode='42501'; end if;
  select * into c from public.source_connections where id=p_connection and provider=p_provider for update;
  if not found or c.status not in ('active','revocation_pending') or (c.status='active' and not c.own_analytics)
     or not exists(select 1 from public.users u join public.role_capabilities rc on rc.role=u.role
       and rc.capability=case when c.purpose='purchasing' then 'invoice.confirm' else 'inventory.adjust' end and rc.granted
       where u.id=c.operator_id and u.organization_id=c.organization_id and u.role in ('owner','manager')) then
    raise exception 'forbidden: Source unavailable' using errcode='42501';
  end if;
  if c.lease_until>clock_timestamp() then return null; end if;
  update public.source_connections set lease_token=v_token,lease_until=clock_timestamp()+interval '2 minutes' where id=c.id;
  return jsonb_build_object('connectionId',c.id,'organizationId',c.organization_id,'provider',c.provider,'accountKey',c.account_key,
    'token',v_token,'generation',c.generation,'status',c.status,'checkpoint',c.checkpoint,'checkpointVersion',c.checkpoint_version,'consent',c.consent);
end $$;
revoke all on function public.source_worker_lease_v1(uuid,text) from public,anon,authenticated,service_role;
grant execute on function public.source_worker_lease_v1(uuid,text) to service_role;

-- Private helper shared by provider pages and native retained-file acceptance.
-- The caller already holds the connection row lock. Nothing here posts an effect.
create function public.source_accept_object_v1(p_connection uuid,p_object jsonb) returns uuid
language plpgsql security definer set search_path='' as $$
declare c public.source_connections; v_id uuid; v_hash text; old public.source_intake;
begin
  select * into strict c from public.source_connections where id=p_connection;
  if c.status<>'active' or not c.own_analytics then raise exception 'forbidden: Source is inactive' using errcode='42501'; end if;
  if jsonb_typeof(p_object) is distinct from 'object' or p_object - array['objectId','revision','deliveryId','effectiveAt','payload'] <> '{}'::jsonb
     or coalesce(length(p_object->>'objectId') not between 1 and 300,true)
     or coalesce(length(p_object->>'revision') not between 1 and 150,true)
     or coalesce(length(p_object->>'deliveryId') not between 1 and 300,true)
     or jsonb_typeof(p_object->'payload') is distinct from 'object' or octet_length((p_object->'payload')::text)>524288 then
    raise exception 'invalid: Source object required' using errcode='22023';
  end if;
  v_hash:=encode(extensions.digest(convert_to((p_object->'payload')::text,'UTF8'),'sha256'),'hex');
  select i.* into old from public.source_deliveries d join public.source_intake i on i.id=d.intake_id
    where d.connection_id=c.id and d.delivery_id=p_object->>'deliveryId';
  if found and (old.object_id is distinct from p_object->>'objectId' or old.revision is distinct from p_object->>'revision' or old.payload_hash<>v_hash
    or old.effective_at is distinct from (p_object->>'effectiveAt')::timestamptz) then
    raise exception 'conflict: Delivery identity changed' using errcode='23505';
  end if;
  insert into public.source_intake(organization_id,connection_id,object_id,revision,effective_at,payload,payload_hash)
    values(c.organization_id,c.id,p_object->>'objectId',p_object->>'revision',(p_object->>'effectiveAt')::timestamptz,p_object->'payload',v_hash)
    on conflict(connection_id,object_id,revision) do nothing returning id into v_id;
  if v_id is null then
    select * into old from public.source_intake where connection_id=c.id and object_id=p_object->>'objectId' and revision=p_object->>'revision';
    if old.payload_hash<>v_hash or old.effective_at is distinct from (p_object->>'effectiveAt')::timestamptz then
      raise exception 'conflict: Source revision changed' using errcode='23505';
    end if;
    v_id:=old.id;
  end if;
  insert into public.source_deliveries(connection_id,delivery_id,intake_id) values(c.id,p_object->>'deliveryId',v_id) on conflict do nothing;
  return v_id;
end $$;
revoke all on function public.source_accept_object_v1(uuid,jsonb) from public,anon,authenticated,service_role;

create function public.source_accept_page_v1(p_connection uuid,p_token uuid,p_version bigint,p_next jsonb,p_objects jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare c public.source_connections; obj jsonb; ids jsonb:='[]'; v_id uuid;
begin
  c:=public.source_assert_worker_v1(p_connection,p_token);
  if c.status<>'active' or p_version is distinct from c.checkpoint_version then raise exception 'conflict: Source checkpoint changed' using errcode='23505'; end if;
  if jsonb_typeof(p_next) is distinct from 'object' or octet_length(p_next::text)>32768
    or jsonb_typeof(p_objects) is distinct from 'array' or jsonb_array_length(p_objects)>100 then
    raise exception 'invalid: Bounded source page required' using errcode='22023';
  end if;
  for obj in select value from jsonb_array_elements(p_objects) loop
    v_id:=public.source_accept_object_v1(c.id,obj); ids:=ids||jsonb_build_array(v_id);
  end loop;
  update public.source_connections set checkpoint=p_next,checkpoint_version=checkpoint_version+1,last_success_at=clock_timestamp(),
    source_effective_at=(select max(effective_at) from public.source_intake where connection_id=c.id),last_error_code=null,updated_at=clock_timestamp() where id=c.id;
  return jsonb_build_object('version',1,'intakeIds',ids,'checkpointVersion',c.checkpoint_version+1);
end $$;
revoke all on function public.source_accept_page_v1(uuid,uuid,bigint,jsonb,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.source_accept_page_v1(uuid,uuid,bigint,jsonb,jsonb) to service_role;

create function public.source_claim_v1(p_connection uuid,p_token uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare c public.source_connections; i public.source_intake;
begin
  c:=public.source_assert_worker_v1(p_connection,p_token);
  if c.status<>'active' then raise exception 'forbidden: Source is inactive' using errcode='42501'; end if;
  update public.source_intake set state='failed',last_error_code='retry_exhausted',lease_token=null,lease_until=null
    where connection_id=c.id and state='processing' and lease_until<=clock_timestamp() and attempts>=5;
  select * into i from public.source_intake where connection_id=c.id and attempts<5 and
    ((state='pending' and retry_at<=clock_timestamp()) or (state='processing' and lease_until<=clock_timestamp()))
    order by received_at,id for update skip locked limit 1;
  if not found then return null; end if;
  update public.source_intake set state='processing',attempts=attempts+1,lease_token=p_token,lease_until=c.lease_until where id=i.id;
  return jsonb_build_object('version',1,'intakeId',i.id,'objectId',i.object_id,'revision',i.revision,'effectiveAt',i.effective_at,'payload',i.payload,'attempt',i.attempts+1);
end $$;
revoke all on function public.source_claim_v1(uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function public.source_claim_v1(uuid,uuid) to service_role;

create function public.source_fail_v1(p_connection uuid,p_token uuid,p_intake uuid,p_code text) returns void
language plpgsql security definer set search_path='' as $$
declare c public.source_connections; i public.source_intake;
begin
  c:=public.source_assert_worker_v1(p_connection,p_token);
  if c.status<>'active' or p_code not in ('provider_unavailable','invalid_source') or p_code is null then
    raise exception 'invalid: Source failure code required' using errcode='22023';
  end if;
  select * into i from public.source_intake where id=p_intake and connection_id=c.id and state='processing' and lease_token=p_token and lease_until>clock_timestamp() for update;
  if not found then raise exception 'conflict: Source claim expired' using errcode='23505'; end if;
  update public.source_intake set state=case when attempts>=5 or p_code='invalid_source' then 'failed' else 'pending' end,
    retry_at=clock_timestamp()+make_interval(secs=>least(3600,30*(2^attempts)::integer)),
    lease_token=null,lease_until=null,last_error_code=p_code where id=i.id;
  update public.source_connections set last_error_code=p_code,updated_at=clock_timestamp() where id=c.id;
end $$;
revoke all on function public.source_fail_v1(uuid,uuid,uuid,text) from public,anon,authenticated,service_role;
grant execute on function public.source_fail_v1(uuid,uuid,uuid,text) to service_role;

create function public.source_health_v1() returns jsonb
language plpgsql security definer set search_path='' as $$
begin
  if auth.role() is distinct from 'authenticated' or public.is_owner_or_manager() is not true or not public.role_has_capability(auth.uid(),'invoice.confirm') then
    raise exception 'forbidden: Source permission required' using errcode='42501';
  end if;
  return coalesce((select jsonb_agg(jsonb_build_object('id',c.id,'provider',c.provider,'purpose',c.purpose,'status',c.status,
    'lastSuccessAt',c.last_success_at,'sourceEffectiveAt',c.source_effective_at,'lastErrorCode',c.last_error_code,
    'pending',(select count(*) from public.source_intake where connection_id=c.id and state in ('pending','processing')),
    'review',(select count(*) from public.source_intake where connection_id=c.id and state='review'),
    'failed',(select count(*) from public.source_intake where connection_id=c.id and state='failed')) order by c.created_at,c.id)
    from public.source_connections c where c.organization_id=public.current_organization_id()),'[]'::jsonb);
end $$;
revoke all on function public.source_health_v1() from public,anon,authenticated,service_role;
grant execute on function public.source_health_v1() to authenticated;

create function public.source_credential_validate_v1(p_envelope jsonb) returns void
language plpgsql set search_path='' as $$
begin
  if jsonb_typeof(p_envelope) is distinct from 'object' or p_envelope - array['version','keyId','iv','tag','ciphertext'] <> '{}'::jsonb
    or p_envelope->>'version' is distinct from 'source-aes256gcm-v1'
    or coalesce(p_envelope->>'keyId' !~ '^[A-Za-z0-9_-]{1,64}$',true)
    or coalesce(p_envelope->>'iv' !~ '^[A-Za-z0-9+/]{16}$',true)
    or coalesce(p_envelope->>'tag' !~ '^[A-Za-z0-9+/]{22}==$' ,true)
    or coalesce(length(p_envelope->>'ciphertext') not between 4 and 65536,true)
    or coalesce(p_envelope->>'ciphertext' !~ '^[A-Za-z0-9+/]+={0,2}$',true) then
    raise exception 'invalid: Protected source credential required' using errcode='22023';
  end if;
end $$;
revoke all on function public.source_credential_validate_v1(jsonb) from public,anon,authenticated,service_role;

-- Called only after the server validates the provider grant and one-use OAuth
-- state. The connection was created by the operator; no worker supplies a tenant.
create function public.source_credential_bind_v1(p_connection uuid,p_provider text,p_generation bigint,p_envelope jsonb) returns void
language plpgsql security definer set search_path='' as $$
declare c public.source_connections;
begin
  if auth.role() is distinct from 'service_role' then raise exception 'forbidden: Source worker required' using errcode='42501'; end if;
  select * into c from public.source_connections where id=p_connection and provider=p_provider and provider<>'file' for update;
  if not found or c.generation is distinct from p_generation or c.status not in ('pending','needs_reauth') or not c.own_analytics
    or not exists(select 1 from public.users u join public.role_capabilities rc on rc.role=u.role
      and rc.capability=case when c.purpose='purchasing' then 'invoice.confirm' else 'inventory.adjust' end and rc.granted
      where u.id=c.operator_id and u.organization_id=c.organization_id and u.role in ('owner','manager')) then
    raise exception 'forbidden: Source authorization expired' using errcode='42501';
  end if;
  perform public.source_credential_validate_v1(p_envelope);
  insert into public.source_credentials(connection_id,envelope) values(c.id,p_envelope)
    on conflict(connection_id) do update set envelope=excluded.envelope,version=source_credentials.version+1,updated_at=clock_timestamp();
  update public.source_connections set status='active',generation=generation+1,lease_token=null,lease_until=null,last_error_code=null,updated_at=clock_timestamp() where id=c.id;
end $$;
revoke all on function public.source_credential_bind_v1(uuid,text,bigint,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.source_credential_bind_v1(uuid,text,bigint,jsonb) to service_role;

create function public.source_credential_read_v1(p_connection uuid,p_token uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare c public.source_connections; result jsonb;
begin
  c:=public.source_assert_worker_v1(p_connection,p_token);
  select jsonb_build_object('version',version,'envelope',envelope,'usage',case when c.status='revocation_pending' then 'revoke_only' else 'capture' end)
    into result from public.source_credentials where connection_id=c.id;
  return result;
end $$;
revoke all on function public.source_credential_read_v1(uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function public.source_credential_read_v1(uuid,uuid) to service_role;

create function public.source_credential_save_v1(p_connection uuid,p_token uuid,p_version bigint,p_envelope jsonb) returns void
language plpgsql security definer set search_path='' as $$
declare c public.source_connections;
begin
  c:=public.source_assert_worker_v1(p_connection,p_token);
  if c.status<>'active' then raise exception 'forbidden: Source is inactive' using errcode='42501'; end if;
  perform public.source_credential_validate_v1(p_envelope);
  update public.source_credentials set envelope=p_envelope,version=version+1,updated_at=clock_timestamp()
    where connection_id=c.id and version=p_version;
  if not found then raise exception 'conflict: Source credential changed' using errcode='23505'; end if;
end $$;
revoke all on function public.source_credential_save_v1(uuid,uuid,bigint,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.source_credential_save_v1(uuid,uuid,bigint,jsonb) to service_role;

create function public.source_worker_release_v1(p_connection uuid,p_token uuid,p_error text default null) returns void
language plpgsql security definer set search_path='' as $$
declare c public.source_connections;
begin
  c:=public.source_assert_worker_v1(p_connection,p_token);
  if p_error is not null and p_error not in ('provider_unavailable','invalid_source','needs_reauth','revocation_failed') then
    raise exception 'invalid: Safe source error code required' using errcode='22023';
  end if;
  update public.source_connections set lease_token=null,lease_until=null,last_error_code=p_error,
    status=case when p_error='needs_reauth' and c.status='active' then 'needs_reauth' else status end,
    updated_at=clock_timestamp() where id=c.id;
end $$;
revoke all on function public.source_worker_release_v1(uuid,uuid,text) from public,anon,authenticated,service_role;
grant execute on function public.source_worker_release_v1(uuid,uuid,text) to service_role;

create function public.source_revoked_v1(p_connection uuid,p_token uuid) returns void
language plpgsql security definer set search_path='' as $$
declare c public.source_connections;
begin
  c:=public.source_assert_worker_v1(p_connection,p_token);
  if c.status<>'revocation_pending' then raise exception 'conflict: Disconnect first' using errcode='23505'; end if;
  delete from public.source_credentials where connection_id=c.id;
  update public.source_connections set status='disconnected',lease_token=null,lease_until=null,last_error_code=null,updated_at=clock_timestamp() where id=c.id;
end $$;
revoke all on function public.source_revoked_v1(uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function public.source_revoked_v1(uuid,uuid) to service_role;
