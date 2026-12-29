-- Retire the database half of the hosted inference transport (the second PR of
-- #874's two-PR drop; camera/CV package G, WS14-GAP).
--
-- Why: the paid hosted-inference relay was retired in #874. Nothing has called
-- begin/complete/release/cleanup_hosted_inference_request(s) since, and no web,
-- agent, Desktop or phone code reads public.hosted_inference_requests (main and
-- production web f7261811 checked with git grep on 2026-10-22). The QA camera
-- review helper, the last reader, stopped in the first PR of this pair (#1074).
--
-- Three functions still read the table. plpgsql is late-bound, so a bare DROP
-- TABLE would succeed and they would then fail at runtime. Each is redefined
-- here first, otherwise identical to its latest definition:
--   * guard_room_pending_inference (rooms delete trigger; 20260920140825):
--     room deletion still refuses pending/needs_review camera readings and
--     unfinished webcam events.
--   * remove_camera_safely (20260924145501): the "middle of a detection" lease
--     guard goes (no lease can be taken any more). A camera whose only history
--     was a hosted request is now deleted rather than retained, because that
--     history is deleted below.
--   * reassociate_saved_camera (20261022230000): an unused reconnect candidate
--     is judged by the remaining history tables; credential-path checks stay.
-- Then the four RPCs and the table are dropped.
--
-- Locks: dropping the table removes its foreign keys, which briefly takes
-- ACCESS EXCLUSIVE on organizations, agents and cameras as well as the table.
-- lock_timeout bounds the wait; a timeout fails the migration cleanly and it
-- can be re-run.
--
-- Reversible: NO for the data. The rows (194 in the 2026-10-18 audit) are
-- deleted permanently; only a backup restores them. The objects can be rebuilt
-- from 20260731172826 and 20260908180519, and the three functions restored
-- from 20260920140825, 20260924145501 and 20261022230000.
--
-- Approval: plan DECISIONS.md section 5, "APPROVED to open PR (2026-10-18);
-- applies only on the team's merge".
begin;
set local lock_timeout = '10s';

create or replace function public.guard_room_pending_inference()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if exists (
    select 1 from public.inference_results ir
      where ir.source_room_id = old.id and ir.status in ('pending', 'needs_review')
  ) or exists (
    select 1 from public.camera_events ce
      join public.cameras c on c.id = ce.camera_id and c.organization_id = ce.organization_id
      where ce.organization_id = old.organization_id and ce.status = 'needs_review'
        and (c.room_id = old.id or c.device_info->>'removed_room_id' = old.id::text)
        and not (ce.ai_raw_response is null and ce.detections is null and ce.snapshot_url is null
          and ce.created_at < now() - interval '10 minutes')
  ) then
    raise exception 'conflict: review or finish this room''s camera detections before deleting it';
  end if;
  return old;
end $$;

create or replace function public.reassociate_saved_camera(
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
        -- Keep main's broader name check beside the shared Helper rule, so the
        -- cloud refuses any path either one flags (it fails closed).
        p_local_connection->>'rtsp_path' ~* '[?&][^=]*(auth|token|key|pass|secret|signature)[^=]*=' or
        camera_attribution.rtsp_path_has_credentials(p_local_connection->>'rtsp_path'))) then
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

  if not exists(select 1 from public.inference_results where camera_id = p_camera_id)
    and not exists(select 1 from public.camera_events where camera_id = p_camera_id)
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

-- Nothing reads the table any more; drop the transport's RPCs, then the table
-- (its indexes, constraints and grants go with it).
drop function if exists public.begin_hosted_inference_request(uuid, uuid, text);
drop function if exists public.complete_hosted_inference_request(uuid, uuid, text, uuid, jsonb);
drop function if exists public.release_hosted_inference_request(uuid, uuid, text, uuid);
drop function if exists public.cleanup_hosted_inference_requests(timestamptz, integer);
drop table if exists public.hosted_inference_requests;

notify pgrst, 'reload schema';
commit;
