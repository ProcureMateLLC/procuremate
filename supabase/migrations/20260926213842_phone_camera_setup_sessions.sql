-- PM-532 / PM-546. Approved 2026-09-26. Additive private setup
-- coordination; no credentials, images, inventory writes, or feature activation.
-- Live safety: creates new objects only; no backfill or live-table rewrite.
-- Reversal: disable the API, revoke these entry points, retain committed receipts;
-- a later anti-migration can remove the new schema once clients no longer use it.
begin;
set local lock_timeout = '10s';

create schema camera_setup;
revoke all on schema camera_setup from public, anon, authenticated, service_role;
create table camera_setup.sessions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  requested_by uuid not null references public.users(id) on delete cascade,
  agent_id uuid not null references public.agents(id) on delete cascade,
  request_id uuid not null,
  nonce_hash bytea not null check(octet_length(nonce_hash)=32),
  state text not null default 'armed'
    check(state in ('armed','ready','authorized','prepared','committed','revoked')),
  created_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null default clock_timestamp() + interval '5 minutes',
  local_address inet,
  local_port integer check(local_port between 1024 and 65535),
  certificate_sha256 text check(certificate_sha256 ~ '^[0-9a-f]{64}$'),
  authorization_id uuid,
  prepared_camera_id uuid,
  prepared_room_id uuid,
  prepared_box jsonb,
  prepared_snapshot jsonb,
  prepared_at timestamptz,
  committed_camera_id uuid,
  committed_at timestamptz,
  unique(organization_id,requested_by,request_id),
  check(expires_at > created_at and expires_at <= created_at + interval '5 minutes 1 second')
);
create unique index camera_setup_one_active_runtime on camera_setup.sessions(agent_id)
  where state in ('armed','ready','authorized','prepared');
create index camera_setup_expiry on camera_setup.sessions(expires_at)
  where state <> 'committed';
alter table camera_setup.sessions enable row level security;
revoke all on camera_setup.sessions from public, anon, authenticated, service_role;
comment on table camera_setup.sessions is
 'Private short-lived phone setup coordination. Only scoped RPCs can read/write. Never store camera credentials, media or TLS private keys.';

create function camera_setup.assert_actor(p_org uuid,p_user uuid) returns void
language plpgsql set search_path = '' as $$
begin
  perform 1 from public.users u join public.organizations o on o.id=u.organization_id
    where u.id=p_user and u.organization_id=p_org and u.role in ('owner','manager')
      and u.removed_at is null and o.deleted_at is null for share of u;
  if not found then raise exception 'forbidden: camera setup requires a current administrator'; end if;
  if not exists(select 1 from public.organizations where id=p_org and plan='pro') then
    raise exception 'forbidden: cameras are included with Pro. Choose Pro in Settings > Billing';
  end if;
end $$;

create function camera_setup.receipt(p_session camera_setup.sessions) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object('id',p_session.id,'agent_id',p_session.agent_id,
    'state',case when p_session.expires_at <= clock_timestamp() and p_session.state not in ('committed','revoked')
      then 'expired' else p_session.state end,
    'expires_at',p_session.expires_at,
    'endpoint',case when p_session.expires_at > clock_timestamp() and p_session.state in ('ready','authorized','prepared')
      then jsonb_build_object('address',host(p_session.local_address),'port',p_session.local_port,
        'certificate_sha256',p_session.certificate_sha256) else null end,
    'prepared',case when p_session.state in ('prepared','committed') then jsonb_build_object(
      'camera_id',p_session.prepared_camera_id,'room_id',p_session.prepared_room_id,
      'monitoring_box',p_session.prepared_box) else null end,
    'committed_camera_id',p_session.committed_camera_id);
$$;

create function public.phone_camera_setup_start(p_request_id uuid,p_agent_id uuid,p_nonce_hash text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_org uuid := public.current_organization_id(); v_session camera_setup.sessions;
begin
  perform camera_setup.assert_actor(v_org,auth.uid());
  if p_request_id is null or p_agent_id is null or p_nonce_hash is null or p_nonce_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'invalid: setup request and nonce required';
  end if;
  -- Serialize starts on the same runtime without changing its camera ownership.
  -- All session writers take this advisory lock before a session row lock.
  perform pg_advisory_xact_lock(hashtextextended('phone-camera-setup:' || p_agent_id::text,0));
  perform 1 from public.agents where id=p_agent_id and organization_id=v_org
    and token_hash is not null and status in ('online','offline') for share;
  if not found then raise exception 'not found: linked camera runtime'; end if;
  select * into v_session from camera_setup.sessions where organization_id=v_org
    and requested_by=auth.uid() and request_id=p_request_id;
  if found then
    if v_session.agent_id <> p_agent_id or v_session.nonce_hash <> decode(p_nonce_hash,'hex') then
      raise exception 'conflict: setup request changed';
    end if;
    return camera_setup.receipt(v_session);
  end if;
  update camera_setup.sessions set state='revoked' where agent_id=p_agent_id
    and state in ('armed','ready','authorized','prepared') and expires_at <= clock_timestamp();
  if exists(select 1 from camera_setup.sessions where agent_id=p_agent_id
    and state in ('armed','ready','authorized','prepared')) then
    raise exception 'conflict: another phone is setting up this runtime';
  end if;
  -- Bounded cleanup on a new request, scoped to this actor/tenant. Committed
  -- receipts are durable because a Helper may reconcile after a long shutdown.
  delete from camera_setup.sessions where id in (
    select id from camera_setup.sessions where organization_id=v_org and requested_by=auth.uid()
      and state='revoked' and expires_at < clock_timestamp()-interval '1 day'
      order by expires_at limit 50);
  insert into camera_setup.sessions(organization_id,requested_by,agent_id,request_id,nonce_hash)
    values(v_org,auth.uid(),p_agent_id,p_request_id,decode(p_nonce_hash,'hex')) returning * into v_session;
  return camera_setup.receipt(v_session);
end $$;

create function public.phone_camera_setup_session(p_session_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_org uuid := public.current_organization_id(); v_session camera_setup.sessions;
begin
  perform camera_setup.assert_actor(v_org,auth.uid());
  select * into v_session from camera_setup.sessions where id=p_session_id
    and organization_id=v_org and requested_by=auth.uid();
  if not found then raise exception 'not found: camera setup session'; end if;
  if v_session.state <> 'committed' and not exists(select 1 from public.agents
    where id=v_session.agent_id and organization_id=v_org and token_hash is not null
      and status in ('online','offline')) then
    raise exception 'conflict: camera runtime is no longer linked';
  end if;
  return camera_setup.receipt(v_session);
end $$;

-- Service-only wrappers are called after the route authenticates the exact
-- Helper token. User routes use the user's JWT and the separate user functions.
create function public.agent_phone_camera_setup_session(p_agent_id uuid,p_organization_id uuid,p_session_id uuid default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_session camera_setup.sessions;
begin
  if not exists(select 1 from public.agents where id=p_agent_id and organization_id=p_organization_id
    and token_hash is not null and status in ('online','offline')) then return 'null'::jsonb; end if;
  select s.* into v_session from camera_setup.sessions s
    join public.users u on u.id=s.requested_by and u.organization_id=s.organization_id
    join public.organizations o on o.id=s.organization_id
    where s.agent_id=p_agent_id and s.organization_id=p_organization_id
      and u.removed_at is null and u.role in ('owner','manager') and o.deleted_at is null and o.plan='pro'
      and ((p_session_id is null and s.state in ('armed','ready','authorized','prepared') and s.expires_at > clock_timestamp())
        or (p_session_id=s.id and s.state <> 'revoked' and (s.state='committed' or s.expires_at > clock_timestamp())))
    order by s.created_at desc limit 1;
  if not found then return 'null'::jsonb; end if;
  return camera_setup.receipt(v_session);
end $$;

create function public.agent_phone_camera_setup_update(
  p_agent_id uuid,p_organization_id uuid,p_session_id uuid,p_action text,p_payload jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_session camera_setup.sessions; v_address inet; v_port int; v_pin text;
  v_camera public.cameras; v_camera_id uuid; v_room_id uuid; v_box jsonb;
  v_x numeric; v_y numeric; v_w numeric; v_h numeric; v_age numeric; v_authorization uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended('phone-camera-setup:' || p_agent_id::text,0));
  select * into v_session from camera_setup.sessions where id=p_session_id
    and agent_id=p_agent_id and organization_id=p_organization_id for update;
  if not found then raise exception 'not found: camera setup session'; end if;
  perform camera_setup.assert_actor(v_session.organization_id,v_session.requested_by);
  if not exists(select 1 from public.agents where id=p_agent_id and organization_id=p_organization_id
    and token_hash is not null and status in ('online','offline')) then
    raise exception 'conflict: camera runtime is no longer linked';
  end if;
  if p_action='revoke' then
    if v_session.state <> 'committed' then
      update camera_setup.sessions set state='revoked' where id=p_session_id returning * into v_session;
    end if;
    return camera_setup.receipt(v_session);
  end if;
  if v_session.expires_at <= clock_timestamp() or v_session.state='revoked' then
    raise exception 'conflict: camera setup expired; start again';
  end if;
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then raise exception 'invalid: setup payload'; end if;
  if p_action='endpoint' then
    if p_payload-array['address','port','certificate_sha256'] <> '{}'::jsonb then raise exception 'invalid: setup endpoint fields'; end if;
    v_address := (p_payload->>'address')::inet; v_port := (p_payload->>'port')::int; v_pin := p_payload->>'certificate_sha256';
    if v_address is null or family(v_address) <> 4 or masklen(v_address) <> 32
      or not (v_address << inet '10.0.0.0/8' or v_address << inet '172.16.0.0/12' or v_address << inet '192.168.0.0/16')
      or v_port is null or v_port not between 1024 and 65535 or v_pin is null or v_pin !~ '^[0-9a-f]{64}$' then
      raise exception 'invalid: setup requires a private IPv4 endpoint and certificate pin';
    end if;
    if v_session.state <> 'armed' then
      if v_session.local_address=v_address and v_session.local_port=v_port and v_session.certificate_sha256=v_pin then
        return camera_setup.receipt(v_session);
      end if;
      raise exception 'conflict: setup endpoint changed; start again';
    end if;
    update camera_setup.sessions set state='ready',local_address=v_address,local_port=v_port,certificate_sha256=v_pin
      where id=p_session_id returning * into v_session;
  elsif p_action='authorize' then
    if p_payload-array['nonce_hash','authorization_id'] <> '{}'::jsonb then raise exception 'invalid: setup authorization fields'; end if;
    v_authorization := (p_payload->>'authorization_id')::uuid;
    if v_authorization is null or p_payload->>'nonce_hash' is null
      or p_payload->>'nonce_hash' !~ '^[0-9a-f]{64}$'
      or v_session.nonce_hash <> decode(p_payload->>'nonce_hash','hex')
      or (v_session.state <> 'ready' and not (v_session.state='authorized' and v_session.authorization_id=v_authorization)) then
      raise exception 'conflict: setup authorization rejected';
    end if;
    update camera_setup.sessions set state='authorized',authorization_id=v_authorization
      where id=p_session_id returning * into v_session;
  elsif p_action='prepare' then
    if p_payload-array['camera_id','room_id','monitoring_box','frame_age_ms'] <> '{}'::jsonb then raise exception 'invalid: setup preparation fields'; end if;
    v_camera_id := (p_payload->>'camera_id')::uuid; v_room_id := (p_payload->>'room_id')::uuid;
    v_box := p_payload->'monitoring_box'; v_age := (p_payload->>'frame_age_ms')::numeric;
    v_x := (v_box->>'x')::numeric; v_y := (v_box->>'y')::numeric; v_w := (v_box->>'width')::numeric; v_h := (v_box->>'height')::numeric;
    if v_box is null or jsonb_typeof(v_box) <> 'object' or v_box-array['x','y','width','height'] <> '{}'::jsonb
      or v_x is null or v_y is null or v_w is null or v_h is null or v_age is null
      or v_x < 0 or v_y < 0 or v_w < 0.05 or v_h < 0.05 or v_x+v_w > 1 or v_y+v_h > 1
      or (v_w >= 0.95 and v_h >= 0.95) or v_age < 0 or v_age > 3000 then
      raise exception 'invalid: draw a shelf area and check a fresh preview';
    end if;
    if v_session.state='prepared' and v_session.prepared_camera_id=v_camera_id
      and v_session.prepared_room_id=v_room_id and v_session.prepared_box=v_box then
      return camera_setup.receipt(v_session);
    end if;
    if v_session.state <> 'authorized' then raise exception 'conflict: setup is not authorized for preparation'; end if;
    select * into v_camera from public.cameras where id=v_camera_id and organization_id=p_organization_id for update;
    if not found or v_camera.agent_ref is distinct from p_agent_id or v_camera.connection_type <> 'rtsp'
      or v_camera.status <> 'discovered' or v_camera.room_id is not null
      or v_camera.device_info->>'removed_at' is not null or v_camera.device_info->>'setup_dismissed_at' is not null
      or v_camera.device_info->>'reassociated_to' is not null then
      raise exception 'conflict: choose an available camera on this runtime';
    end if;
    if not exists(select 1 from public.rooms where id=v_room_id and organization_id=p_organization_id
      and lower(btrim(name)) <> 'unassigned') then raise exception 'not found: ordinary camera room'; end if;
    update camera_setup.sessions set state='prepared',prepared_camera_id=v_camera_id,prepared_room_id=v_room_id,
      prepared_box=v_box,prepared_snapshot=public.camera_reconnect_snapshot(v_camera),prepared_at=clock_timestamp()
      where id=p_session_id returning * into v_session;
  else raise exception 'invalid: unsupported setup operation';
  end if;
  return camera_setup.receipt(v_session);
end $$;

create function public.phone_camera_setup_commit(p_session_id uuid,p_monitoring_acknowledged boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_org uuid := public.current_organization_id(); v_session camera_setup.sessions; v_agent uuid; v_camera public.cameras; v_zone uuid;
begin
  perform camera_setup.assert_actor(v_org,auth.uid());
  select agent_id into v_agent from camera_setup.sessions where id=p_session_id
    and organization_id=v_org and requested_by=auth.uid();
  if not found then raise exception 'not found: camera setup session'; end if;
  perform pg_advisory_xact_lock(hashtextextended('phone-camera-setup:' || v_agent::text,0));
  select * into v_session from camera_setup.sessions where id=p_session_id for update;
  if p_monitoring_acknowledged is not true then raise exception 'invalid: camera monitoring must be acknowledged'; end if;
  -- A replay only returns history. It never reactivates a camera paused/removed
  -- since the original commit and never reapplies an obsolete room/area.
  if v_session.state='committed' then return camera_setup.receipt(v_session); end if;
  if v_session.expires_at <= clock_timestamp() or v_session.state='revoked' then
    raise exception 'conflict: camera setup expired; start again';
  end if;
  if v_session.state <> 'prepared' or v_session.prepared_at < clock_timestamp()-interval '25 seconds' then
    raise exception 'conflict: a fresh local preview must be prepared before saving';
  end if;
  select * into v_camera from public.cameras where id=v_session.prepared_camera_id and organization_id=v_org for update;
  if not found or v_camera.agent_ref is distinct from v_agent
    or public.camera_reconnect_snapshot(v_camera) is distinct from v_session.prepared_snapshot then
    raise exception 'conflict: camera changed; check its preview again';
  end if;
  -- Reuse the only guarded activation/assignment operation, including its
  -- runtime lock and tenant-serialized camera capacity trigger.
  perform public.activate_camera_for_room(v_camera.id,v_session.prepared_room_id,'Unassigned camera',true);
  select id into v_zone from public.zones where camera_id=v_camera.id and organization_id=v_org
    and label='Inventory area' order by created_at,id limit 1 for update;
  if v_zone is null then
    insert into public.zones(organization_id,camera_id,label,bounding_box)
      values(v_org,v_camera.id,'Inventory area',v_session.prepared_box);
  else update public.zones set bounding_box=v_session.prepared_box where id=v_zone; end if;
  update camera_setup.sessions set state='committed',committed_camera_id=v_camera.id,committed_at=clock_timestamp()
    where id=p_session_id returning * into v_session;
  perform public.audit_log_write(v_org,auth.uid(),null,'update','camera',v_camera.id::text,
    jsonb_build_object('operation','phone_camera_setup','session_id',p_session_id,'agent_id',v_agent));
  return camera_setup.receipt(v_session);
end $$;

create function public.phone_camera_setup_revoke(p_session_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_org uuid := public.current_organization_id(); v_session camera_setup.sessions; v_agent uuid;
begin
  perform camera_setup.assert_actor(v_org,auth.uid());
  select agent_id into v_agent from camera_setup.sessions where id=p_session_id
    and organization_id=v_org and requested_by=auth.uid();
  if not found then raise exception 'not found: camera setup session'; end if;
  perform pg_advisory_xact_lock(hashtextextended('phone-camera-setup:' || v_agent::text,0));
  select * into v_session from camera_setup.sessions where id=p_session_id for update;
  if v_session.state <> 'committed' then
    update camera_setup.sessions set state='revoked' where id=p_session_id returning * into v_session;
  end if;
  return camera_setup.receipt(v_session);
end $$;

revoke all on all functions in schema camera_setup from public,anon,authenticated,service_role;
revoke all on function public.phone_camera_setup_start(uuid,uuid,text),public.phone_camera_setup_session(uuid),
 public.phone_camera_setup_commit(uuid,boolean),public.phone_camera_setup_revoke(uuid) from public,anon,service_role;
grant execute on function public.phone_camera_setup_start(uuid,uuid,text),public.phone_camera_setup_session(uuid),
 public.phone_camera_setup_commit(uuid,boolean),public.phone_camera_setup_revoke(uuid) to authenticated;
revoke all on function public.agent_phone_camera_setup_session(uuid,uuid,uuid),
 public.agent_phone_camera_setup_update(uuid,uuid,uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.agent_phone_camera_setup_session(uuid,uuid,uuid),
 public.agent_phone_camera_setup_update(uuid,uuid,uuid,text,jsonb) to service_role;
notify pgrst,'reload schema';
commit;
