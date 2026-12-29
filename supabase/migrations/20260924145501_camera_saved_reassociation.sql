-- PM-562. Explicitly reconnect an IP-only saved camera without changing its ID,
-- inventory history, room, consent, pause state, or watched area.
-- Additive, no backfill/table rewrite. Reversal: revoke the RPC and remove its
-- triggers/functions after disabling the UI; retain receipts and retired aliases.
begin;
set local lock_timeout = '10s';
create table public.camera_reassociations (
  request_id uuid primary key,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  agent_id uuid not null references public.agents(id) on delete cascade,
  saved_camera_id uuid not null references public.cameras(id) on delete cascade,
  candidate_camera_id uuid not null unique references public.cameras(id) on delete cascade,
  expected_saved jsonb not null,
  expected_candidate jsonb not null,
  receipt jsonb not null,
  created_at timestamptz not null default clock_timestamp(),
  check (saved_camera_id <> candidate_camera_id)
);
create index camera_reassociations_helper_latest on public.camera_reassociations
  (agent_id, organization_id, saved_camera_id, created_at desc, request_id desc);
alter table public.camera_reassociations enable row level security;
revoke all on public.camera_reassociations from public, anon, authenticated;
grant select on public.camera_reassociations to service_role;
comment on table public.camera_reassociations is
  'Private durable reconnect receipts. Written only by the admin transaction; helpers read their own receipts through the authenticated agent API.';

create function public.camera_reconnect_snapshot(p_camera public.cameras)
returns jsonb language sql immutable set search_path = '' as $$
  select jsonb_build_object(
    'ip_address', p_camera.ip_address, 'mac_address', p_camera.mac_address,
    'rtsp_url', regexp_replace(p_camera.rtsp_url,'^(rtsps?://)[^/]*@','\1','i'),
    'onvif_service_url', regexp_replace(p_camera.onvif_service_url,'^(https?://)[^/]*@','\1','i'),
    'onvif_profile_token', p_camera.onvif_profile_token,
    'agent_identity', p_camera.device_info->>'agent_identity',
    'onvif_epr', p_camera.device_info->>'onvif_epr',
    'cloud_provider', p_camera.device_info->>'cloud_provider',
    'cloud_device_id', p_camera.device_info->>'cloud_device_id',
    'removed_at', p_camera.device_info->>'removed_at',
    'setup_dismissed_at', p_camera.device_info->>'setup_dismissed_at',
    'status', p_camera.status, 'room_id', p_camera.room_id
  );
$$;
revoke all on function public.camera_reconnect_snapshot(public.cameras) from public, anon;
grant execute on function public.camera_reconnect_snapshot(public.cameras) to authenticated, service_role;

create function public.guard_retired_camera()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if exists(select 1 from public.organizations where id=old.organization_id)
     and (old.device_info->>'reassociated_to' is not null
       or exists(select 1 from public.camera_reassociations where candidate_camera_id = old.id)) then
    raise exception 'conflict: this discovery was reconnected to a saved camera; refresh camera setup';
  end if;
  if tg_op = 'DELETE' and exists(select 1 from public.organizations where id=old.organization_id)
     and exists(select 1 from public.camera_reassociations where saved_camera_id=old.id) then
    raise exception 'conflict: this camera has reconnect history; remove it through camera settings';
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;
revoke all on function public.guard_retired_camera() from public, anon, authenticated;
create trigger guard_retired_camera before update or delete on public.cameras
for each row execute function public.guard_retired_camera();

create function public.reassociate_saved_camera(
  p_request_id uuid, p_saved_camera_id uuid, p_candidate_camera_id uuid,
  p_agent_id uuid, p_expected_saved jsonb, p_expected_candidate jsonb, p_local_connection jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_org uuid := public.current_organization_id();
  v_saved public.cameras;
  v_candidate public.cameras;
  v_previous public.camera_reassociations;
  v_receipt jsonb;
  v_info jsonb;
begin
  if auth.uid() is null or v_org is null or public.is_owner_or_manager() is not true then
    raise exception 'forbidden: admin access required to reconnect cameras';
  end if;
  if p_request_id is null or p_saved_camera_id is null or p_candidate_camera_id is null
     or p_saved_camera_id = p_candidate_camera_id or p_agent_id is null then
    raise exception 'invalid: two different cameras and a reconnect request are required';
  end if;
  -- Same camera -> helper ordering as the activation/replacement transactions.
  perform 1 from public.cameras where organization_id = v_org
    and id in (p_saved_camera_id, p_candidate_camera_id) order by id for update;
  select * into v_saved from public.cameras where id=p_saved_camera_id and organization_id=v_org;
  if not found then raise exception 'not found: saved camera'; end if;
  select * into v_candidate from public.cameras where id=p_candidate_camera_id and organization_id=v_org;
  if not found then raise exception 'not found: discovered camera'; end if;
  perform 1 from public.agents where id=p_agent_id and organization_id=v_org
    and token_hash is not null and status in ('online','offline') for update;
  if not found or v_saved.agent_ref is distinct from p_agent_id
     or v_candidate.agent_ref is distinct from p_agent_id then
    raise exception 'conflict: both cameras must belong to this linked Desktop';
  end if;

  select * into v_previous from public.camera_reassociations
    where request_id=p_request_id or candidate_camera_id=p_candidate_camera_id;
  if found then
    if v_previous.organization_id=v_org and v_previous.request_id=p_request_id
       and v_previous.saved_camera_id=p_saved_camera_id and v_previous.agent_id=p_agent_id
       and v_previous.candidate_camera_id=p_candidate_camera_id
       and v_previous.expected_saved=p_expected_saved
       and v_previous.expected_candidate=p_expected_candidate
       and v_previous.receipt->'local_connection'=p_local_connection
       and public.camera_reconnect_snapshot(v_saved)=v_previous.receipt->'saved_snapshot' then
      return v_previous.receipt;
    end if;
    raise exception 'conflict: reconnect already completed or camera changed; refresh camera setup';
  end if;
  if p_expected_saved is distinct from public.camera_reconnect_snapshot(v_saved)
     or p_expected_candidate is distinct from public.camera_reconnect_snapshot(v_candidate) then
    raise exception 'conflict: camera details changed; refresh camera setup';
  end if;
  if v_saved.connection_type <> 'rtsp' or v_candidate.connection_type <> 'rtsp'
     or v_saved.ip_address is null or v_candidate.ip_address is null
     or v_saved.ip_address = v_candidate.ip_address
     or v_saved.device_info->>'removed_at' is not null
     or v_saved.device_info->>'reassociated_to' is not null
     or v_saved.mac_address is not null
     or nullif(v_saved.device_info->>'onvif_epr','') is not null
     or nullif(v_saved.device_info->>'cloud_provider','') is not null
     or nullif(v_saved.device_info->>'cloud_device_id','') is not null
     or coalesce(v_saved.device_info->>'agent_identity','ip:' || v_saved.ip_address)
          <> 'ip:' || v_saved.ip_address then
    raise exception 'conflict: saved camera must have only its previous IP identity';
  end if;
  if v_candidate.status <> 'discovered' or v_candidate.room_id is not null
     or v_candidate.frame_egress_acknowledged_at is not null
     or v_candidate.frame_egress_acknowledged_by is not null
     or v_candidate.device_info->>'removed_at' is not null
     or v_candidate.device_info->>'setup_dismissed_at' is not null
     or v_candidate.device_info->>'reassociated_to' is not null
     or exists(select 1 from public.zones where camera_id=p_candidate_camera_id)
     or exists(select 1 from public.camera_events where camera_id=p_candidate_camera_id)
     or exists(select 1 from public.inference_results where camera_id=p_candidate_camera_id)
     or exists(select 1 from public.hosted_inference_requests where camera_id=p_candidate_camera_id)
     or exists(select 1 from public.camera_stock_reviews where camera_id=p_candidate_camera_id)
     or exists(select 1 from camera_attribution.areas where counting_camera_id=p_candidate_camera_id) then
    raise exception 'conflict: choose an unused discovered camera';
  end if;
  -- Only a secret-free, preview-verified stream target crosses this boundary.
  -- The helper derives its ONVIF URL from the trusted discovery snapshot.
  if p_local_connection is null or jsonb_typeof(p_local_connection) <> 'object'
     or (p_local_connection - array['identity_key','ip','mac','onvif_epr','rtsp_port','rtsp_scheme','rtsp_path']) <> '{}'::jsonb
     or p_local_connection->>'ip' is distinct from v_candidate.ip_address
     or p_local_connection->>'mac' is distinct from v_candidate.mac_address
     or p_local_connection->>'onvif_epr' is distinct from v_candidate.device_info->>'onvif_epr'
     or p_local_connection->>'identity_key' is distinct from coalesce(v_candidate.device_info->>'agent_identity','ip:' || v_candidate.ip_address)
     or coalesce(v_candidate.rtsp_url,'') ~* '^[a-z]+://[^/]*@'
     or coalesce(v_candidate.onvif_service_url,'') ~* '^[a-z]+://[^/]*@'
     or coalesce(p_local_connection->>'rtsp_scheme','rtsp') not in ('rtsp','rtsps')
     or (p_local_connection->>'rtsp_port' is not null and
       (p_local_connection->>'rtsp_port' !~ '^[0-9]{1,5}$' or
        (p_local_connection->>'rtsp_port')::int not between 1 and 65535))
     or (p_local_connection->>'rtsp_path' is not null and
       (length(p_local_connection->>'rtsp_path') > 2048 or
        p_local_connection->>'rtsp_path' !~ '^/[^@#]*$' or
        p_local_connection->>'rtsp_path' ~* '[?&][^=]*(auth|token|key|pass|secret|signature)[^=]*=')) then
    raise exception 'invalid: reconnect stream identity must match discovery and contain no credentials';
  end if;
  -- Free the exact (org, IP, RTSP URL) slot before assigning it to the saved ID.
  update public.cameras set ip_address=null, mac_address=null, rtsp_url=null,
    onvif_service_url=null, onvif_profile_token=null, status='paused',
    device_info=jsonb_build_object('reassociated_to',p_saved_camera_id,
      'setup_dismissed_at',now(), 'reassociation_request_id',p_request_id)
    where id=p_candidate_camera_id;
  v_info := (coalesce(v_saved.device_info,'{}')
    - 'agent_identity' - 'onvif_epr' - 'cloud_provider' - 'cloud_device_id')
    || jsonb_strip_nulls(jsonb_build_object(
      'agent_identity',v_candidate.device_info->>'agent_identity',
      'onvif_epr',v_candidate.device_info->>'onvif_epr',
      'cloud_provider',v_candidate.device_info->>'cloud_provider',
      'cloud_device_id',v_candidate.device_info->>'cloud_device_id'));
  update public.cameras set ip_address=v_candidate.ip_address,
    mac_address=v_candidate.mac_address, rtsp_url=v_candidate.rtsp_url,
    onvif_service_url=v_candidate.onvif_service_url,
    onvif_profile_token=v_candidate.onvif_profile_token, device_info=v_info,
    last_seen_at=null
    where id=p_saved_camera_id returning * into v_saved;
  v_receipt := jsonb_build_object('request_id',p_request_id,'agent_id',p_agent_id,
    'saved_camera_id',p_saved_camera_id,'candidate_camera_id',p_candidate_camera_id,
    'saved_snapshot',public.camera_reconnect_snapshot(v_saved), 'local_connection',p_local_connection);
  insert into public.camera_reassociations(request_id, organization_id, agent_id,
    saved_camera_id,candidate_camera_id,expected_saved,expected_candidate,receipt)
    values(p_request_id,v_org,p_agent_id,p_saved_camera_id,p_candidate_camera_id,
      p_expected_saved,p_expected_candidate,v_receipt);
  perform public.audit_log_write(v_org,auth.uid(),null,'update','camera',p_saved_camera_id::text,
    jsonb_build_object('operation','camera_reassociation','request_id',p_request_id,
      'candidate_camera_id',p_candidate_camera_id,'agent_id',p_agent_id));
  return v_receipt;
end;
$$;
revoke all on function public.reassociate_saved_camera(uuid,uuid,uuid,uuid,jsonb,jsonb,jsonb) from public, anon;
grant execute on function public.reassociate_saved_camera(uuid,uuid,uuid,uuid,jsonb,jsonb,jsonb) to authenticated;

-- Return the latest receipt per saved camera, without a history cutoff. The
-- current endpoint/owner is checked in the same read snapshot. Only the trusted
-- agent API may call this, after deriving both IDs from helper authentication.
create function public.agent_camera_reassociation_receipts(p_agent_id uuid, p_organization_id uuid)
returns jsonb language sql stable set search_path = '' as $$
  select coalesce(jsonb_agg(latest.receipt), '[]'::jsonb)
  from (
    select distinct on (saved_camera_id) saved_camera_id, receipt
    from public.camera_reassociations
    where agent_id=p_agent_id and organization_id=p_organization_id
    order by saved_camera_id, created_at desc, request_id desc
  ) latest
  join public.cameras c on c.id=latest.saved_camera_id
  where c.agent_ref=p_agent_id and c.organization_id=p_organization_id
    and c.device_info->>'removed_at' is null
    and (public.camera_reconnect_snapshot(c) - 'status' - 'room_id')
      = ((latest.receipt->'saved_snapshot') - 'status' - 'room_id');
$$;
revoke all on function public.agent_camera_reassociation_receipts(uuid,uuid) from public, anon, authenticated;
grant execute on function public.agent_camera_reassociation_receipts(uuid,uuid) to service_role;

-- Reconnect receipts are history too; normal removal remains a soft removal.
create or replace function public.remove_camera_safely(p_camera_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_org uuid := public.current_organization_id();
  v_camera public.cameras%rowtype;
  v_info jsonb;
  v_room_name text;
begin
  if auth.uid() is null or v_org is null or public.is_owner_or_manager() is not true then
    raise exception 'forbidden: admin access required to remove cameras';
  end if;
  select * into v_camera from public.cameras
    where id = p_camera_id and organization_id = v_org for update;
  if not found then raise exception 'not found: camera'; end if;
  select name into v_room_name from public.rooms
    where id = v_camera.room_id and organization_id = v_org for update;
  perform 1 from public.hosted_inference_requests hir
    where hir.organization_id = v_org and hir.camera_id = p_camera_id order by hir.id for update;
  if exists (
    select 1 from public.hosted_inference_requests hir
      where hir.organization_id = v_org and hir.camera_id = p_camera_id
        and hir.status = 'in_progress' and hir.expires_at > now()
  ) then
    raise exception 'conflict: this camera is in the middle of a detection — try again in a minute';
  end if;

  if not exists(select 1 from public.inference_results where camera_id = p_camera_id)
    and not exists(select 1 from public.camera_events where camera_id = p_camera_id)
    and not exists(select 1 from public.hosted_inference_requests where camera_id = p_camera_id)
    and not exists(select 1 from public.camera_stock_reviews where camera_id = p_camera_id)
    and not exists(select 1 from public.camera_reassociations where saved_camera_id = p_camera_id) then
    delete from public.cameras where id = p_camera_id and organization_id = v_org;
    return jsonb_build_object('disposition', 'deleted');
  end if;

  v_info := case when jsonb_typeof(v_camera.device_info) = 'object'
    then v_camera.device_info else '{}'::jsonb end;
  -- Retried removals preserve the first removal time and former room, including
  -- while a restored camera is still waiting for its old webcam reviews.
  v_info := v_info || jsonb_build_object(
    'setup_dismissed_at', coalesce(nullif(v_info->>'setup_dismissed_at', ''), now()::text),
    'removed_at', coalesce(nullif(v_info->>'removed_at', ''), now()::text),
    'removed_room_id', coalesce(to_jsonb(v_camera.room_id), v_info->'removed_room_id'),
    'removed_room_name', coalesce(to_jsonb(v_room_name), v_info->'removed_room_name')
  );
  perform set_config('procuremate.camera_assignment_rpc', '1', true);
  perform set_config('procuremate.camera_activation_rpc', '1', true);
  perform set_config('procuremate.camera_removal_rpc', '1', true);
  update public.cameras set status = 'paused', room_id = null, last_seen_at = null,
    frame_egress_acknowledged_at = null, frame_egress_acknowledged_by = null,
    device_info = v_info where id = p_camera_id and organization_id = v_org;
  perform set_config('procuremate.camera_assignment_rpc', '', true);
  perform set_config('procuremate.camera_activation_rpc', '', true);
  perform set_config('procuremate.camera_removal_rpc', '', true);
  return jsonb_build_object('disposition', 'removed');
end $$;
revoke all on function public.remove_camera_safely(uuid) from public, anon;
grant execute on function public.remove_camera_safely(uuid) to authenticated;


notify pgrst, 'reload schema';
commit;
