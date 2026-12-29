-- PM-513: removing a used camera stops monitoring and preserves its audit trail.
-- Reversal: restore the prior guard/delete definitions and drop the two new
-- RPCs. Leave the additive camera_removed audit enum value unused on reversal;
-- rebuilding the enum would risk existing audit rows. No table rewrite/backfill.
begin;

alter type public.audit_action_t add value if not exists 'camera_removed';

create or replace function public.guard_camera_room_assignment() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_changed boolean;
begin
  v_changed := case when tg_op = 'INSERT' then new.room_id is not null
    else new.room_id is distinct from old.room_id end;
  if not v_changed then return new; end if;
  if auth.role() = 'authenticated' then
    if coalesce(current_setting('procuremate.camera_assignment_rpc', true), '') <> '1' then
      raise exception 'forbidden: camera assignment must use the camera setup workflow';
    end if;
    perform set_config('procuremate.camera_assignment_rpc', '', true);
  end if;
  if new.room_id is not null and exists(select 1 from public.rooms
      where id = new.room_id and lower(name) in ('unassigned', 'receiving')) then
    raise exception 'forbidden: a camera cannot be assigned to a reserved room';
  end if;

  -- Only removal may detach with a webcam backlog. It saves the former room
  -- below; every later assignment must resolve that backlog before reuse.
  if tg_op = 'UPDATE' and new.room_id is null and new.status = 'paused'
    and coalesce(current_setting('procuremate.camera_removal_rpc', true), '') = '1' then
    perform set_config('procuremate.camera_removal_rpc', '', true);
    return new;
  end if;
  if new.room_id is not null and nullif(new.device_info->>'removed_at', '') is not null then
    raise exception 'conflict: restore this camera before assigning it to a room';
  end if;
  if tg_op = 'UPDATE' then
    delete from public.camera_events ce where ce.camera_id = old.id
      and ce.organization_id = old.organization_id and ce.status = 'needs_review'
      and ce.ai_raw_response is null and ce.detections is null and ce.snapshot_url is null
      and ce.created_at < now() - interval '10 minutes';
    if exists(select 1 from public.camera_events ce where ce.camera_id = old.id
      and ce.organization_id = old.organization_id and ce.status = 'needs_review') then
      raise exception 'conflict: review this camera''s pending detections before moving or removing it';
    end if;
    if new.room_id is not null then
      new.device_info := new.device_info - 'removed_room_id' - 'removed_room_name';
    end if;
  end if;
  return new;
end $$;

create or replace function public.guard_room_pending_inference()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if exists (
    select 1 from public.inference_results ir
      where ir.source_room_id = old.id and ir.status in ('pending', 'needs_review')
  ) or exists (
    select 1 from public.hosted_inference_requests hir where hir.source_room_id = old.id
      and (hir.status <> 'completed' or not exists (
        select 1 from public.inference_results ir where ir.organization_id = hir.organization_id
          and ir.camera_id = hir.camera_id and ir.agent_request_id = hir.agent_request_id
      ))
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

create function public.remove_camera_safely(p_camera_id uuid)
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
    and not exists(select 1 from public.camera_stock_reviews where camera_id = p_camera_id) then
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

create function public.restore_camera(p_camera_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_org uuid := public.current_organization_id();
  v_camera public.cameras%rowtype;
  v_info jsonb;
begin
  if auth.uid() is null or v_org is null or public.is_owner_or_manager() is not true then
    raise exception 'forbidden: admin access required to restore cameras';
  end if;
  select * into v_camera from public.cameras
    where id = p_camera_id and organization_id = v_org for update;
  if not found then raise exception 'not found: camera'; end if;
  v_info := case when jsonb_typeof(v_camera.device_info) = 'object'
    then v_camera.device_info else '{}'::jsonb end;
  if not (v_info ? 'setup_dismissed_at' or v_info ? 'removed_at') then return; end if;
  -- A removed camera must return through setup. Its last room is kept only to
  -- protect pending webcam reviews; assignment clears it once the queue is empty.
  if nullif(v_info->>'removed_at', '') is not null then
    if v_camera.room_id is not null then
      raise exception 'conflict: camera assignment changed; reopen camera setup';
    end if;
    update public.cameras set status = 'discovered', last_seen_at = null,
      device_info = v_info - 'setup_dismissed_at' - 'removed_at'
      where id = p_camera_id and organization_id = v_org;
  else
    update public.cameras set device_info = v_info - 'setup_dismissed_at'
      where id = p_camera_id and organization_id = v_org;
  end if;
end $$;
revoke all on function public.restore_camera(uuid) from public, anon;
grant execute on function public.restore_camera(uuid) to authenticated;

-- Older app builds sweep snapshots after this void RPC succeeds. Refuse a used
-- camera here so an old client cannot erase the evidence retained by removal.
-- Raising rolls the delegated removal back; unused-camera deletes stay compatible.
create or replace function public.delete_camera_safely(p_camera_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if public.remove_camera_safely(p_camera_id)->>'disposition' = 'removed' then
    raise exception 'conflict: this camera has history; reload the app to remove it safely';
  end if;
end $$;

notify pgrst, 'reload schema';
commit;
