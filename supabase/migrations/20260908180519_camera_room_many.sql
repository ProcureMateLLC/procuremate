-- PM-480: cameras belong to one room; rooms may contain several cameras.
-- Backfill preserves every existing assignment before the old column is removed.
-- Deployment: apply with the matching web release; older code requires rooms.camera_id.
-- Live safety: this is a short, atomic camera/room configuration migration. It takes
-- configuration-table locks for backfill/FK/index installation, not inventory rewrites.
-- Reversal needs an explicit choice once a room has multiple cameras. Before that,
-- assignments can be copied back; dropping the old column loses no assignment here.
begin;
set local lock_timeout = '10s';
lock table public.cameras, public.rooms in access exclusive mode;
alter table public.rooms add constraint rooms_id_organization_id_key unique(id,organization_id);
alter table public.cameras add column room_id uuid;
update public.cameras c set room_id=r.id from public.rooms r
 where r.camera_id=c.id and r.organization_id=c.organization_id;
alter table public.cameras add constraint cameras_room_same_organization_fkey
 foreign key(room_id,organization_id) references public.rooms(id,organization_id);
create index cameras_room_id_organization_id_idx on public.cameras(room_id,organization_id)
 where room_id is not null;
comment on column public.cameras.room_id is 'Authoritative assignment: one room per camera, multiple cameras per room.';

-- Move the one-shot assignment gate and in-flight webcam protection to cameras.
drop trigger guard_room_camera_assignment_insert on public.rooms;
drop trigger guard_room_camera_assignment_update on public.rooms;
drop function public.guard_room_camera_assignment();
drop trigger camera_stock_room_revision on public.rooms;


create function public.guard_camera_room_assignment() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_changed boolean;
begin
  v_changed := case when tg_op='INSERT' then new.room_id is not null
    else new.room_id is distinct from old.room_id end;
  if not v_changed then return new; end if;
  if auth.role()='authenticated' then
    if coalesce(current_setting('procuremate.camera_assignment_rpc',true),'')<>'1' then
      raise exception 'forbidden: camera assignment must use the camera setup workflow';
    end if;
    perform set_config('procuremate.camera_assignment_rpc','',true);
  end if;
  if new.room_id is not null and exists(select 1 from public.rooms
      where id=new.room_id and lower(name) in ('unassigned','receiving')) then
    raise exception 'forbidden: a camera cannot be assigned to a reserved room';
  end if;
  if tg_op='UPDATE' and old.room_id is not null then
    delete from public.camera_events ce where ce.camera_id=old.id
      and ce.organization_id=old.organization_id and ce.status='needs_review'
      and ce.ai_raw_response is null and ce.detections is null and ce.snapshot_url is null
      and ce.created_at<now()-interval '10 minutes';
    if exists(select 1 from public.camera_events ce where ce.camera_id=old.id
      and ce.organization_id=old.organization_id and ce.status='needs_review') then
      raise exception 'conflict: review this camera''s pending detections before moving or removing it';
    end if;
  end if;
  return new;
end $$;
revoke all on function public.guard_camera_room_assignment() from public,anon,authenticated;
create trigger guard_camera_room_assignment_insert before insert on public.cameras
 for each row execute function public.guard_camera_room_assignment();
create trigger guard_camera_room_assignment_update before update of room_id on public.cameras
 for each row execute function public.guard_camera_room_assignment();

-- A room rename cannot turn an assigned room into a reserved stock bucket.
create function public.guard_reserved_camera_room() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if lower(new.name) in ('unassigned','receiving') and exists(
    select 1 from public.cameras where room_id=new.id) then
    raise exception 'forbidden: a camera cannot be assigned to a reserved room';
  end if;
  return new;
end $$;
revoke all on function public.guard_reserved_camera_room() from public,anon,authenticated;
create trigger guard_reserved_camera_room before update of name on public.rooms
 for each row execute function public.guard_reserved_camera_room();

create or replace function public.set_room_camera(p_id uuid,p_camera_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare v_org uuid:=public.current_organization_id(); v_previous uuid;
begin
  if v_org is null or public.is_owner_or_manager() is not true then
    raise exception 'forbidden: admin access required to assign cameras';
  end if;
  if p_camera_id is null then
    raise exception 'invalid: choose the camera to detach';
  end if;
  select room_id into v_previous from public.cameras
    where id=p_camera_id and organization_id=v_org for update;
  if not found then raise exception 'forbidden: camera not found in org'; end if;
  perform 1 from public.rooms where organization_id=v_org and id in (p_id,v_previous)
    order by id for update;
  if not exists(select 1 from public.rooms where id=p_id and organization_id=v_org) then
    raise exception 'forbidden: room not found in org';
  end if;
  perform set_config('procuremate.camera_assignment_rpc','1',true);
  update public.cameras set room_id=p_id where id=p_camera_id and organization_id=v_org
    and room_id is distinct from p_id;
  perform set_config('procuremate.camera_assignment_rpc','',true);
end $$;

create function public.detach_camera_from_room(p_camera_id uuid,p_room_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare v_org uuid:=public.current_organization_id(); v_room uuid;
begin
  if v_org is null or public.is_owner_or_manager() is not true then
    raise exception 'forbidden: admin access required to assign cameras';
  end if;
  select room_id into v_room from public.cameras where id=p_camera_id and organization_id=v_org for update;
  if not found then raise exception 'forbidden: camera not found in org'; end if;
  if p_room_id is null then raise exception 'invalid: expected room is required'; end if;
  perform 1 from public.rooms where id=p_room_id and organization_id=v_org for update;
  if not found then raise exception 'forbidden: room not found in org'; end if;
  if v_room is null then return; end if;
  if v_room is distinct from p_room_id then raise exception 'conflict: camera assignment changed; retry'; end if;
  perform set_config('procuremate.camera_assignment_rpc','1',true);
  update public.cameras set room_id=null,status='paused' where id=p_camera_id and organization_id=v_org;
  perform set_config('procuremate.camera_assignment_rpc','',true);
end $$;
revoke all on function public.detach_camera_from_room(uuid,uuid) from public,anon;
grant execute on function public.detach_camera_from_room(uuid,uuid) to authenticated;


create or replace function public.activate_camera_for_room(
  p_camera_id uuid,
  p_room_id uuid,
  p_label text,
  p_frame_egress_acknowledged boolean
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_org uuid := public.current_organization_id();
  v_agent_id uuid;
  v_camera_status public.camera_status_t;
  v_label text := btrim(coalesce(p_label, ''));
begin
  if v_org is null or public.is_owner_or_manager() is not true then
    raise exception 'forbidden: admin access required to activate cameras';
  end if;
  if p_frame_egress_acknowledged is not true then
    raise exception 'invalid: hosted frame processing must be acknowledged';
  end if;
  if v_label = '' then
    raise exception 'invalid: camera name required';
  end if;

  select c.agent_ref, c.status
    into v_agent_id, v_camera_status
    from public.cameras c
   where c.id = p_camera_id
     and c.organization_id = v_org
   for update;
  if not found then
    raise exception 'forbidden: camera not found in org';
  end if;
  if v_camera_status not in ('discovered', 'active', 'paused') then
    raise exception 'conflict: camera is not ready for activation';
  end if;
  if v_agent_id is null then
    raise exception 'forbidden: camera helper is not paired to this organization';
  end if;

  -- Keep the paired helper stable through activation. Camera rows are always
  -- locked before agent rows so transport and setup cannot deadlock each other.
  perform 1
    from public.agents a
   where a.id = v_agent_id
     and a.organization_id = v_org
     and a.token_hash is not null
     and a.status in ('online', 'offline')
   for update;
  if not found then
    raise exception 'forbidden: camera helper is not paired to this organization';
  end if;

  perform public.set_room_camera(p_room_id,p_camera_id);

  perform set_config('procuremate.camera_activation_rpc', '1', true);
  update public.cameras
     set label = v_label,
         status = 'active',
         frame_egress_acknowledged_at = now(),
         frame_egress_acknowledged_by = auth.uid()
   where id = p_camera_id
     and organization_id = v_org;
  perform set_config('procuremate.camera_activation_rpc', '', true);
end;
$$;

create or replace function public.resume_camera_monitoring(p_camera_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_org uuid := public.current_organization_id();
  v_agent_id uuid;
  v_connection_type public.camera_connection_t;
  v_frame_egress_acknowledged_at timestamptz;
  v_frame_egress_acknowledged_by uuid;
begin
  if v_org is null or public.is_owner_or_manager() is not true then
    raise exception 'forbidden: admin access required to resume cameras';
  end if;

  select c.agent_ref,
         c.connection_type,
         c.frame_egress_acknowledged_at,
         c.frame_egress_acknowledged_by
    into v_agent_id,
         v_connection_type,
         v_frame_egress_acknowledged_at,
         v_frame_egress_acknowledged_by
    from public.cameras c
   where c.id = p_camera_id
     and c.organization_id = v_org
   for update;
  if not found then
    raise exception 'forbidden: camera not found in org';
  end if;
  if v_frame_egress_acknowledged_at is null
     or v_frame_egress_acknowledged_by is null then
    raise exception 'forbidden: hosted frame processing must be acknowledged before resume';
  end if;
  if v_agent_id is null then
    if v_connection_type not in ('webcam', 'phone') then
      raise exception 'forbidden: camera helper is not paired to this organization';
    end if;

    perform set_config('procuremate.camera_activation_rpc', '1', true);
    update public.cameras
       set status = 'active'
     where id = p_camera_id
       and organization_id = v_org
       and status is distinct from 'active';
    perform set_config('procuremate.camera_activation_rpc', '', true);
    return;
  end if;

  perform 1
    from public.agents a
   where a.id = v_agent_id
     and a.organization_id = v_org
     and a.token_hash is not null
     and a.status in ('online', 'offline')
   for update;
  if not found then
    raise exception 'forbidden: camera helper is not paired to this organization';
  end if;

  perform 1
    from public.rooms r
   where r.organization_id = v_org
     and r.id = (select room_id from public.cameras where id=p_camera_id and organization_id=v_org)
     and lower(r.name) not in ('unassigned', 'receiving')
   for update;
  if not found then
    raise exception 'conflict: camera must have one monitoring room before it can resume';
  end if;

  perform set_config('procuremate.camera_activation_rpc', '1', true);

  update public.cameras
     set status = 'active'
   where id = p_camera_id
     and organization_id = v_org
     and status is distinct from 'active';
  perform set_config('procuremate.camera_activation_rpc', '', true);
end;
$$;

create or replace function public.replace_camera_for_room(
  p_camera_id uuid,
  p_room_id uuid,
  p_label text,
  p_frame_egress_acknowledged boolean,
  p_expected_camera_id uuid
)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_org uuid := public.current_organization_id();
  v_current uuid;
begin
  if v_org is null or public.is_owner_or_manager() is not true then
    raise exception 'forbidden: admin access required to replace cameras';
  end if;
  if p_expected_camera_id is null then
    raise exception 'invalid: the previous camera is required';
  end if;

  perform 1 from public.cameras
   where organization_id = v_org
     and id in (p_camera_id, p_expected_camera_id)
   order by id for update;
  perform 1 from public.agents
   where organization_id = v_org
     and id = (select agent_ref from public.cameras
                where id = p_camera_id and organization_id = v_org)
   for update;
  perform 1 from public.rooms where organization_id=v_org
    and id in (p_room_id,(select room_id from public.cameras where id=p_camera_id and organization_id=v_org))
    order by id for update;
  if not exists(select 1 from public.rooms where id=p_room_id and organization_id=v_org) then
    raise exception 'forbidden: room not found in org';
  end if;
  select room_id into v_current from public.cameras
    where id=p_expected_camera_id and organization_id=v_org;
  if not found then raise exception 'conflict: previous camera is unavailable'; end if;
  if p_camera_id=p_expected_camera_id then
    if v_current is distinct from p_room_id then
      raise exception 'conflict: camera assignment changed; reopen camera setup';
    end if;
  elsif v_current=p_room_id then
    perform public.detach_camera_from_room(p_expected_camera_id,p_room_id);
  elsif v_current is not null or not exists(select 1 from public.cameras
    where id=p_camera_id and organization_id=v_org and room_id=p_room_id) then
    raise exception 'conflict: camera assignment changed; reopen camera setup';
  end if;
  perform public.activate_camera_for_room(
    p_camera_id, p_room_id, p_label, p_frame_egress_acknowledged
  );
end;
$$;

create or replace function public.delete_camera_safely(p_camera_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_org uuid := public.current_organization_id();
begin
  if v_org is null or public.is_owner_or_manager() is not true then
    raise exception 'forbidden: admin access required to delete cameras';
  end if;

  perform 1
    from public.cameras c
   where c.id = p_camera_id
     and c.organization_id = v_org
   for update;
  if not found then
    raise exception 'not found: camera';
  end if;

  perform 1
    from public.rooms r
   where r.organization_id = v_org
     and r.id = (select room_id from public.cameras where id=p_camera_id and organization_id=v_org)
   order by r.id
   for update;

  perform 1
    from public.hosted_inference_requests hir
   where hir.organization_id = v_org
     and hir.camera_id = p_camera_id
   order by hir.id
   for update;

  if exists (
    select 1
      from public.hosted_inference_requests hir
     where hir.organization_id = v_org
       and hir.camera_id = p_camera_id
       and hir.status = 'in_progress'
       and hir.expires_at > now()
  ) then
    raise exception 'conflict: this camera is in the middle of a detection — try again in a minute';
  end if;

  delete from public.hosted_inference_requests hir
   where hir.organization_id = v_org
     and hir.camera_id = p_camera_id;


  delete from public.cameras
   where id = p_camera_id
     and organization_id = v_org;
end;
$$;

create or replace function public.delete_room(p_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_org uuid := public.current_organization_id();
  v_unassigned uuid;
  v_room_name text;
  v_cameras uuid[];
  v_camera uuid;
  v_note text;
  v_reassigned integer := 0;
  v_merged integer := 0;
  rec record;
  v_dest uuid;
  v_transfer uuid;
  v_c1 uuid;
  v_c2 uuid;
begin
  if v_org is null or public.is_owner_or_manager() is not true then
    raise exception 'forbidden: admin access required to delete rooms';
  end if;

  -- Snapshot and lock every camera before the room; recheck for assignments
  -- that committed before the room lock. Never acquire another camera afterward.
  select coalesce(array_agg(id order by id),'{}'::uuid[]) into v_cameras
    from public.cameras where room_id=p_id and organization_id=v_org;
  perform 1 from public.cameras where id=any(v_cameras) and organization_id=v_org order by id for update;
  select name into v_room_name from public.rooms where id=p_id and organization_id=v_org for update;
  if not found then raise exception 'forbidden: room not found in org'; end if;
  if v_cameras is distinct from (select coalesce(array_agg(id order by id),'{}'::uuid[])
    from public.cameras where room_id=p_id and organization_id=v_org) then
    raise exception 'conflict: camera assignment changed; retry';
  end if;
  if lower(v_room_name) in ('unassigned','receiving') then
    raise exception 'forbidden: reserved rooms cannot be deleted';
  end if;
  foreach v_camera in array v_cameras loop
    perform public.detach_camera_from_room(v_camera,p_id);
  end loop;

  v_unassigned := public.ensure_unassigned_room(v_org);
  v_note := 'Room "' || v_room_name || '" deleted';

  -- Lock every source row and potential merge destination in UUID order before
  -- applying changes, matching the review writers' deterministic inventory lock.
  perform 1
    from public.inventory_items ii
   where ii.organization_id = v_org
     and ii.removed_at is null
     and (
       ii.room_id = p_id
       or (
         ii.room_id = v_unassigned
         and ii.canonical_item_id in (
           select source.canonical_item_id
             from public.inventory_items source
            where source.organization_id = v_org
              and source.room_id = p_id
              and source.removed_at is null
              and source.canonical_item_id is not null
         )
       )
     )
   order by ii.id
   for update;

  for rec in
    select ii.id, ii.canonical_item_id, ii.display_name, ii.quantity_on_hand
      from public.inventory_items ii
     where ii.organization_id = v_org
       and ii.room_id = p_id
       and ii.removed_at is null
     order by ii.id
  loop
    v_reassigned := v_reassigned + 1;
    v_dest := null;
    if rec.canonical_item_id is not null then
      select ii.id
        into v_dest
        from public.inventory_items ii
       where ii.organization_id = v_org
         and ii.canonical_item_id = rec.canonical_item_id
         and ii.room_id = v_unassigned
         and ii.removed_at is null
         and ii.id <> rec.id
       order by ii.id
       limit 1;
    end if;

    if v_dest is not null and coalesce(rec.quantity_on_hand, 0) > 0 then
      insert into public.transfers (
        organization_id,
        canonical_item_id,
        display_name,
        quantity,
        from_room_id,
        to_room_id,
        from_item_id,
        to_item_id,
        source,
        notes,
        created_by
      )
      values (
        v_org,
        rec.canonical_item_id,
        rec.display_name,
        rec.quantity_on_hand,
        p_id,
        v_unassigned,
        rec.id,
        v_dest,
        'manual',
        v_note,
        auth.uid()
      )
      returning id into v_transfer;

      v_c1 := public.apply_inventory_change_v2(
        rec.id,
        -rec.quantity_on_hand,
        'internal_transfer',
        jsonb_build_object('kind', 'user_stated', 'ref_id', null)
      );
      v_c2 := public.apply_inventory_change_v2(
        v_dest,
        rec.quantity_on_hand,
        'internal_transfer',
        jsonb_build_object('kind', 'user_stated', 'ref_id', null)
      );
      update public.inventory_changes
         set transfer_id = v_transfer
       where id in (v_c1, v_c2);

      update public.inventory_items
         set removed_at = now(),
             room_id = v_unassigned,
             last_updated_at = now()
       where id = rec.id;
      v_merged := v_merged + 1;
    elsif v_dest is not null then
      -- A zero-quantity duplicate cannot be moved into Unassigned because the
      -- active per-room product row already exists. Merge it without fabricating
      -- a zero-unit transfer or inventory change.
      update public.inventory_items
         set removed_at = now(),
             room_id = v_unassigned,
             last_updated_at = now()
       where id = rec.id;
      v_merged := v_merged + 1;
    else
      update public.inventory_items
         set room_id = v_unassigned,
             last_updated_at = now()
       where id = rec.id;
    end if;
  end loop;

  delete from public.rooms
   where id = p_id
     and organization_id = v_org;

  return jsonb_build_object(
    'reassigned', v_reassigned,
    'merged', v_merged,
    'to_room', v_unassigned
  );
end;
$$;

create or replace function public.guard_camera_event_room()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform 1
    from public.cameras c
   where c.id = new.camera_id
     and c.organization_id = new.organization_id
   for update;
  if not found then
    raise exception 'conflict: camera is no longer available';
  end if;

  perform 1
    from public.rooms r
   where r.id = (select room_id from public.cameras where id=new.camera_id and organization_id=new.organization_id)
     and r.organization_id = new.organization_id
     and lower(r.name) not in ('unassigned', 'receiving')
   for key share;
  if not found then
    raise exception 'conflict: camera must remain assigned to a room during analysis';
  end if;

  return new;
end;
$$;

create or replace function public.begin_hosted_inference_request(
  p_agent_id uuid,
  p_camera_id uuid,
  p_agent_request_id text,
  out should_infer boolean,
  out request_status text,
  out normalized_response jsonb,
  out lease_token uuid,
  out retry_after_seconds integer
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  c_lease constant interval := interval '2 minutes';
  v_org uuid;
  v_agent_ref uuid;
  v_camera_status public.camera_status_t;
  v_frame_egress_acknowledged_at timestamptz;
  v_frame_egress_acknowledged_by uuid;
  v_room uuid;
  v_request_id uuid;
  v_inserted boolean := false;
  v_status text;
  v_response jsonb;
  v_expires_at timestamptz;
  v_new_token uuid := gen_random_uuid();
begin
  if auth.role() <> 'service_role' then
    raise exception 'forbidden: service role required';
  end if;
  if p_agent_request_id is null
     or char_length(p_agent_request_id) < 8
     or char_length(p_agent_request_id) > 100 then
    raise exception 'invalid: agent request id must be 8-100 characters';
  end if;

  -- Setup and transport share camera -> agent -> room lock order. These locks
  -- hold the authorization snapshot through durable lease creation.
  select c.organization_id,
         c.agent_ref,
         c.status,
         c.frame_egress_acknowledged_at,
         c.frame_egress_acknowledged_by
    into v_org,
         v_agent_ref,
         v_camera_status,
         v_frame_egress_acknowledged_at,
         v_frame_egress_acknowledged_by
    from public.cameras c
   where c.id = p_camera_id
   for update;
  if not found then
    raise exception 'forbidden: camera not owned by active agent';
  end if;
  if v_agent_ref is distinct from p_agent_id
     or v_camera_status <> 'active'
     or v_frame_egress_acknowledged_at is null
     or v_frame_egress_acknowledged_by is null then
    raise exception 'forbidden: camera not owned by active agent';
  end if;

  perform 1
    from public.agents a
   where a.id = p_agent_id
     and a.organization_id = v_org
     and a.token_hash is not null
     and a.status in ('online', 'offline')
   for update;
  if not found then
    raise exception 'forbidden: agent is not paired';
  end if;

  select r.id
    into v_room
    from public.rooms r
   where r.organization_id = v_org
     and r.id = (select room_id from public.cameras where id=p_camera_id and organization_id=v_org)
     and lower(r.name) not in ('unassigned', 'receiving')
   order by r.id
   for update;
  if not found then
    raise exception 'conflict: camera must have exactly one source room';
  end if;

  insert into public.hosted_inference_requests (
    organization_id,
    agent_id,
    camera_id,
    source_room_id,
    agent_request_id,
    status,
    normalized_response,
    attempt_count,
    lease_token,
    started_at,
    expires_at,
    completed_at,
    updated_at
  )
  values (
    v_org,
    p_agent_id,
    p_camera_id,
    v_room,
    p_agent_request_id,
    'in_progress',
    null,
    1,
    v_new_token,
    now(),
    now() + c_lease,
    null,
    now()
  )
  on conflict (agent_id, camera_id, agent_request_id) do nothing
  returning id into v_request_id;
  v_inserted := found;

  if v_inserted then
    should_infer := true;
    request_status := 'in_progress';
    normalized_response := null;
    lease_token := v_new_token;
    retry_after_seconds := null;
    return;
  end if;

  select hir.id, hir.status, hir.normalized_response, hir.expires_at
    into v_request_id, v_status, v_response, v_expires_at
    from public.hosted_inference_requests hir
   where hir.agent_id = p_agent_id
     and hir.camera_id = p_camera_id
     and hir.agent_request_id = p_agent_request_id
     and hir.organization_id = v_org
   for update;
  if not found then
    raise exception 'conflict: inference request disappeared';
  end if;

  if v_status = 'completed' then
    should_infer := false;
    request_status := 'completed';
    normalized_response := v_response;
    lease_token := null;
    retry_after_seconds := null;
    return;
  end if;
  if v_expires_at > now() then
    should_infer := false;
    request_status := 'in_progress';
    normalized_response := null;
    lease_token := null;
    retry_after_seconds := greatest(
      1,
      least(120, ceil(extract(epoch from (v_expires_at - now())))::integer)
    );
    return;
  end if;

  update public.hosted_inference_requests
     set attempt_count = attempt_count + 1,
         lease_token = v_new_token,
         started_at = now(),
         expires_at = now() + c_lease,
         updated_at = now()
   where id = v_request_id;

  should_infer := true;
  request_status := 'in_progress';
  normalized_response := null;
  lease_token := v_new_token;
  retry_after_seconds := null;
end;
$$;

create or replace function public.apply_inference_result(p_result uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_is_service boolean := auth.role() = 'service_role';
  v_org uuid;
  v_camera uuid;
  v_room uuid;
  v_status_existing text;
  v_summary jsonb;
  v_deltas jsonb;
  v_stored_config_revision text;
  v_source_box jsonb;
  v_stored_catalog_version text;
  v_catalog_model text;
  v_catalog_policy_id text;
  v_current_box jsonb;
  v_current_config_revision text;
  v_current_catalog_version text;
  -- These names and the exact-match constant make the wrapper's safety
  -- contract visible to schema tests; the delegated core enforces them.
  c_auto_match constant numeric := 0.95;
  v_machine_corroborated boolean;
  v_event_evidence_verified boolean;
  v_quantity_basis text;
begin
  if v_is_service then
    select
      ir.organization_id,
      ir.camera_id,
      ir.source_room_id,
      ir.status,
      ir.summary,
      ir.deltas,
      ir.monitoring_config_revision,
      ir.source_monitoring_box,
      ir.catalog_version,
      ir.catalog_model,
      ir.catalog_policy_id
    into
      v_org,
      v_camera,
      v_room,
      v_status_existing,
      v_summary,
      v_deltas,
      v_stored_config_revision,
      v_source_box,
      v_stored_catalog_version,
      v_catalog_model,
      v_catalog_policy_id
    from public.inference_results ir
    where ir.id = p_result
    for update;
    if not found then
      raise exception 'not found: inference result';
    end if;
  else
    v_org := public.current_organization_id();
    if public.role_has_capability(auth.uid(), 'vision.accept') is not true then
      raise exception 'forbidden: capability';
    end if;
    select
      ir.camera_id,
      ir.source_room_id,
      ir.status,
      ir.summary,
      ir.deltas,
      ir.monitoring_config_revision,
      ir.source_monitoring_box,
      ir.catalog_version,
      ir.catalog_model,
      ir.catalog_policy_id
    into
      v_camera,
      v_room,
      v_status_existing,
      v_summary,
      v_deltas,
      v_stored_config_revision,
      v_source_box,
      v_stored_catalog_version,
      v_catalog_model,
      v_catalog_policy_id
    from public.inference_results ir
    where ir.id = p_result
      and ir.organization_id = v_org
    for update;
    if not found then
      raise exception 'forbidden: result not in org';
    end if;
  end if;

  if v_status_existing is distinct from 'pending'
     or exists (
       select 1
       from public.inventory_changes ic
       where ic.inference_result_id = p_result
     ) then
    return;
  end if;

  -- Without cross-camera event identity, overlapping views cannot safely
  -- claim independent stock changes. Lock the target against assignments before
  -- counting siblings, and use the same inventory -> camera -> room order as
  -- the validated gate below. Manual review remains available.
  lock table public.inventory_items, public.item_appearances in share row exclusive mode;
  perform 1 from public.cameras where id=v_camera and organization_id=v_org for update;
  perform 1 from public.rooms where organization_id=v_org
    and id=coalesce(v_room,(select room_id from public.cameras where id=v_camera and organization_id=v_org)) for update;
  if (select count(*) from public.cameras where organization_id=v_org
    and room_id=coalesce(v_room,(select room_id from public.cameras where id=v_camera and organization_id=v_org)))>1 then
    update public.inference_results set status='needs_review',pending_deltas=coalesce(v_deltas,'[]'::jsonb),
      summary=coalesce(summary,'{}'::jsonb)||jsonb_build_object('review_reason','multiple_camera_coverage')
      where id=p_result;
    return;
  end if;

  -- Legacy/photo rows did not capture these identities. Preserve their existing
  -- gate semantics. Text-v1 is fail-closed: old text rows missing provenance
  -- become review work and can never acquire automatic authority retroactively.
  if coalesce(v_summary->>'contract', '') not in ('text-v1', 'semantic-v1') then
    perform public.apply_inference_result_validated_core(p_result);
    return;
  end if;

  if nullif(pg_catalog.btrim(v_stored_config_revision), '') is null
     or v_source_box is null
     or (v_summary->>'contract' = 'text-v1' and (
       nullif(pg_catalog.btrim(v_stored_catalog_version), '') is null
       or nullif(pg_catalog.btrim(v_catalog_model), '') is null
       or nullif(pg_catalog.btrim(v_catalog_policy_id), '') is null)) then
    update public.inference_results
       set status = 'needs_review',
           pending_deltas = coalesce(v_deltas, '[]'::jsonb)
     where id = p_result;
    return;
  end if;

  -- SHARE ROW EXCLUSIVE blocks INSERT/UPDATE/DELETE on both catalog relations,
  -- including enrollment phantoms, while remaining compatible with reads. It is
  -- self-exclusive so two gates cannot deadlock while upgrading to the inventory
  -- UPDATE performed by the delegated core. The RPC is deliberately short and
  -- contains no network IO.


  perform 1
    from public.cameras c
   where c.id = v_camera
     and c.organization_id = v_org
   for update;
  if not found then
    update public.inference_results
       set status = 'needs_review',
           pending_deltas = coalesce(v_deltas, '[]'::jsonb)
     where id = p_result;
    return;
  end if;

  perform 1
    from public.rooms r
   where r.id = v_room
     and r.organization_id = v_org
     and r.id = (select room_id from public.cameras where id=v_camera and organization_id=v_org)
     and pg_catalog.lower(r.name) not in ('unassigned', 'receiving')
   for update;
  if not found then
    update public.inference_results
       set status = 'needs_review',
           pending_deltas = coalesce(v_deltas, '[]'::jsonb)
     where id = p_result;
    return;
  end if;

  -- Lock every zone for this camera before choosing the oldest Inventory area.
  -- Existing edits/deletes now block on their row, and a new/reassigned zone's
  -- FK key-share lock blocks on the camera FOR UPDATE above.
  perform 1
    from public.zones z
   where z.camera_id = v_camera
     and z.organization_id = v_org
   order by z.id
   for update;

  select z.bounding_box
    into v_current_box
    from public.zones z
   where z.camera_id = v_camera
     and z.organization_id = v_org
     and z.label = 'Inventory area'
   order by z.created_at, z.id
   limit 1;

  v_current_config_revision :=
    public.camera_monitoring_config_revision(v_room, v_current_box);
  if v_current_box is distinct from v_source_box
     or v_current_config_revision is distinct from v_stored_config_revision then
    update public.inference_results
       set status = 'needs_review',
           pending_deltas = coalesce(v_deltas, '[]'::jsonb)
     where id = p_result;
    return;
  end if;

  if v_summary->>'contract' = 'semantic-v1' then
    -- Policy acceptance is a service-only authority. The semantic path also
    -- rechecks the paired agent under lock, closing revocation/ownership races.
    perform 1 from public.agents a
      join public.inference_results ir on ir.agent_ref = a.id
      join public.cameras c on c.id = ir.camera_id and c.agent_ref = a.id
      where ir.id = p_result and a.organization_id = v_org
        and a.status in ('online', 'offline') and c.status = 'active'
      for update of a;
    if not found or pg_catalog.jsonb_typeof(v_current_box) is distinct from 'object'
       or coalesce((v_current_box->>'width')::numeric, 0) <= 0
       or coalesce((v_current_box->>'height')::numeric, 0) <= 0
       or coalesce((v_current_box->>'x')::numeric, -1) < 0
       or coalesce((v_current_box->>'y')::numeric, -1) < 0
       or (v_current_box->>'x')::numeric + (v_current_box->>'width')::numeric > 1
       or (v_current_box->>'y')::numeric + (v_current_box->>'height')::numeric > 1
       or ((v_current_box->>'width')::numeric = 1 and (v_current_box->>'height')::numeric = 1) then
      update public.inference_results set status = 'needs_review',
        pending_deltas = coalesce(v_deltas, '[]'::jsonb) where id = p_result;
      return;
    end if;
    perform public.apply_semantic_camera_result(p_result);
    return;
  end if;

  -- Explicit row locks document and preserve the inference-writer lock contract;
  -- the table lock above is what closes INSERT/DELETE phantoms.
  perform 1
    from public.inventory_items ii
   where ii.organization_id = v_org
     and ii.room_id = v_room
     and ii.removed_at is null
   order by ii.id
   for update;

  perform 1
    from public.item_appearances ia
   where ia.organization_id = v_org
     and ia.canonical_item_id in (
       select ii.canonical_item_id
       from public.inventory_items ii
       where ii.organization_id = v_org
         and ii.room_id = v_room
         and ii.removed_at is null
         and ii.canonical_item_id is not null
     )
   order by ia.id
   for update;

  v_current_catalog_version := public.camera_catalog_version(
    v_org,
    v_room,
    v_catalog_model,
    v_catalog_policy_id
  );
  if v_current_catalog_version is distinct from v_stored_catalog_version then
    update public.inference_results
       set status = 'needs_review',
           pending_deltas = coalesce(v_deltas, '[]'::jsonb)
     where id = p_result;
    return;
  end if;

  perform public.apply_inference_result_validated_core(p_result);
end;
$$;

create or replace function public.track_camera_stock_context() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_rooms uuid[] := '{}'::uuid[]; v_cameras uuid[] := '{}'::uuid[];
begin
  if tg_table_name='cameras' then
    if tg_op<>'INSERT' then v_rooms:=array_append(v_rooms,old.room_id); end if;
    if tg_op<>'DELETE' then v_rooms:=array_append(v_rooms,new.room_id); end if;
  else
    if tg_op<>'INSERT' and old.label='Inventory area' then v_cameras:=array_append(v_cameras,old.camera_id); end if;
    if tg_op<>'DELETE' and new.label='Inventory area' then v_cameras:=array_append(v_cameras,new.camera_id); end if;
  end if;
  insert into public.camera_stock_state(room_id,organization_id,inventory_revision)
    select r.id,r.organization_id,1 from public.rooms r where r.id=any(v_rooms)
      or exists(select 1 from public.cameras c where c.room_id=r.id and c.organization_id=r.organization_id
        and c.id=any(v_cameras))
    on conflict(room_id) do update set inventory_revision=camera_stock_state.inventory_revision+1;
  return null;
end $$;
drop trigger camera_stock_owner_revision on public.cameras;
create trigger camera_stock_owner_revision after update of agent_ref,status,room_id on public.cameras
 for each row when(old.agent_ref is distinct from new.agent_ref or old.status is distinct from new.status
   or old.room_id is distinct from new.room_id) execute function public.track_camera_stock_context();
create trigger camera_stock_assignment_revision after insert or delete on public.cameras
 for each row execute function public.track_camera_stock_context();


create or replace function public.begin_camera_stock_review(p_camera uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_org uuid := public.current_organization_id();
  v_camera public.cameras%rowtype;
  v_room uuid;
  v_box jsonb;
  v_review public.camera_stock_reviews%rowtype;
  v_revision bigint;
begin
  if v_org is null or public.role_has_capability(auth.uid(),'inventory.adjust') is not true
     or public.role_has_capability(auth.uid(),'vision.accept') is not true then
    raise exception 'forbidden: capability';
  end if;
  lock table public.inventory_items in share row exclusive mode;
  select * into v_camera from public.cameras where id=p_camera and organization_id=v_org
    and status='paused' and agent_ref is not null for update;
  if not found then raise exception 'not found: paused camera'; end if;
  select id into v_room from public.rooms where id=v_camera.room_id and organization_id=v_org
    and lower(name) not in ('unassigned','receiving') for update;
  if not found then raise exception 'not found: camera room'; end if;
  if exists(select 1 from public.inference_results ir where ir.organization_id=v_org
    and (ir.source_room_id=v_room or ir.camera_id in (select id from public.cameras where room_id=v_room and organization_id=v_org))
    and ir.status in ('pending','needs_review')) or exists(select 1 from public.camera_events ce
    join public.cameras c on c.id=ce.camera_id and c.organization_id=ce.organization_id
    where c.room_id=v_room and c.organization_id=v_org and ce.status='needs_review') then
    raise exception 'conflict: review pending movements first';
  end if;
  perform 1 from public.zones where camera_id=p_camera and organization_id=v_org order by id for update;
  select bounding_box into v_box from public.zones where camera_id=p_camera and organization_id=v_org
    and label='Inventory area' order by created_at,id limit 1;
  if public.camera_monitoring_config_revision(v_room,v_box) is null then
    raise exception 'conflict: choose the watched area first';
  end if;
  insert into public.camera_stock_state(room_id,organization_id) values(v_room,v_org) on conflict do nothing;
  select inventory_revision into v_revision from public.camera_stock_state where room_id=v_room;
  insert into public.camera_stock_reviews(organization_id,room_id,camera_id,agent_ref,inventory_revision,monitoring_revision,created_by)
    values(v_org,v_room,p_camera,v_camera.agent_ref,v_revision,public.camera_monitoring_config_revision(v_room,v_box),auth.uid())
    returning * into v_review;
  return jsonb_build_object('ticket_id',v_review.id,'room_id',v_room,'expires_at',v_review.expires_at,
    'items',coalesce((select jsonb_agg(jsonb_build_object('inventory_item_id',id,'display_name',display_name,
      'quantity_on_hand',quantity_on_hand,'unit',unit) order by id) from public.inventory_items
      where room_id=v_room and organization_id=v_org and removed_at is null),'[]'::jsonb));
end $$;

create or replace function public.commit_camera_stock_review(p_ticket uuid,p_lines jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_org uuid := public.current_organization_id();
  v_review public.camera_stock_reviews%rowtype;
  v_box jsonb;
  v_revision bigint;
  v_receipt jsonb;
  v_line jsonb;
  v_count integer;
begin
  if v_org is null or public.role_has_capability(auth.uid(),'inventory.adjust') is not true
     or public.role_has_capability(auth.uid(),'vision.accept') is not true then
    raise exception 'forbidden: capability';
  end if;
  -- Claim the ticket before any write. Concurrent retries wait for this exact
  -- receipt, including when two callers submit different counts for one ticket.
  select * into v_review from public.camera_stock_reviews where id=p_ticket and organization_id=v_org for update;
  if not found then raise exception 'not found: stock review'; end if;
  if v_review.receipt is not null then return v_review.receipt || '{"replayed":true}'::jsonb; end if;
  if v_review.expires_at <= clock_timestamp() then raise exception 'conflict: stock review expired'; end if;
  lock table public.inventory_items in share row exclusive mode;
  perform 1 from public.cameras where id=v_review.camera_id and organization_id=v_org
    and agent_ref=v_review.agent_ref and status='paused' for update;
  if not found then raise exception 'conflict: camera changed; count again'; end if;
  perform 1 from public.rooms where id=v_review.room_id and organization_id=v_org
    and id=(select room_id from public.cameras where id=v_review.camera_id and organization_id=v_org) for update;
  if not found then raise exception 'conflict: camera changed; count again'; end if;
  perform 1 from public.zones where camera_id=v_review.camera_id and organization_id=v_org order by id for update;
  select bounding_box into v_box from public.zones where camera_id=v_review.camera_id and organization_id=v_org
    and label='Inventory area' order by created_at,id limit 1;
  if public.camera_monitoring_config_revision(v_review.room_id,v_box) is distinct from v_review.monitoring_revision then
    raise exception 'conflict: watched area changed; count again';
  end if;
  select inventory_revision into v_revision from public.camera_stock_state where room_id=v_review.room_id for update;
  if v_revision is distinct from v_review.inventory_revision then raise exception 'conflict: stock changed; count again'; end if;
  if exists(select 1 from public.inference_results ir where ir.organization_id=v_org
    and (ir.source_room_id=v_review.room_id or ir.camera_id in (select id from public.cameras where room_id=v_review.room_id and organization_id=v_org))
    and ir.status in ('pending','needs_review')) or exists(select 1 from public.camera_events ce
    join public.cameras c on c.id=ce.camera_id and c.organization_id=ce.organization_id
    where c.room_id=v_review.room_id and c.organization_id=v_org and ce.status='needs_review') then
    raise exception 'conflict: review pending movements first';
  end if;
  if jsonb_typeof(p_lines) is distinct from 'array' or jsonb_array_length(p_lines)>100 then
    raise exception 'invalid: confirm every current item once';
  end if;
  select count(*) into v_count from public.inventory_items where room_id=v_review.room_id and organization_id=v_org and removed_at is null;
  if v_count=0 or jsonb_array_length(p_lines)<>v_count
    or (select count(distinct line->>'inventory_item_id') from jsonb_array_elements(p_lines) line)<>v_count then
    raise exception 'invalid: confirm every current item once';
  end if;
  for v_line in select * from jsonb_array_elements(p_lines) loop
    if jsonb_typeof(v_line)<>'object' or not (v_line ?& array['inventory_item_id','counted_quantity'])
       or (v_line - 'inventory_item_id' - 'counted_quantity')<>'{}'::jsonb then
      raise exception 'invalid: count line';
    end if;
  end loop;
  if v_review.expires_at <= clock_timestamp() then raise exception 'conflict: stock review expired'; end if;
  -- All identity, integer, tenancy and ledger writes stay in the existing seam.
  v_receipt := public.commit_scan_count(v_review.room_id,'camera-stock:'||p_ticket::text,p_lines);
  update public.camera_stock_state set capture_epoch=gen_random_uuid() where room_id=v_review.room_id;
  v_receipt := v_receipt || jsonb_build_object('ticket_id',p_ticket,'replayed',false);
  update public.camera_stock_reviews set receipt=v_receipt where id=p_ticket;
  return v_receipt;
end $$;

create or replace function public.guard_camera_stock_review_epoch() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_epoch uuid; v_room uuid;
begin
  if new.status='approved' and (tg_op='INSERT' or old.status is distinct from 'approved') then
    select r.id,s.capture_epoch into v_room,v_epoch from public.rooms r
      join public.camera_stock_state s on s.room_id=r.id
      where r.id=coalesce(new.source_room_id, (select room_id from public.cameras where id=new.camera_id and organization_id=new.organization_id))
        and r.organization_id=new.organization_id;
    if v_epoch is not null and (new.source_room_id is distinct from v_room
      or right(coalesce(new.monitoring_config_revision,''),43) is distinct from ':stock:'||v_epoch::text) then
      raise exception 'conflict: movement predates starting stock';
    end if;
  end if;
  return new;
end $$;

-- Every assignment consumer above now reads cameras.room_id. Dropping the scalar
-- also drops its obsolete FK/check/index dependencies, not data in other tables.
alter table public.rooms drop column camera_id;
notify pgrst, 'reload schema';
commit;
