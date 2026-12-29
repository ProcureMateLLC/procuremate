-- Camera activation and inference writes must converge on one physical room.
-- This migration keeps the existing result-row locks and status/idempotency
-- gates while making the camera->room relationship authoritative.

-- Pairing cleanup needs a terminal state distinct from an offline paired helper.
-- The activation/transport writers below admit only online/offline helpers.
do $$
begin
  if exists (
    select 1
      from public.agents
     where status is null
        or status not in ('unpaired', 'online', 'offline', 'expired')
  ) then
    raise exception
      'preflight: agents contains a status outside unpaired/online/offline/expired';
  end if;
end;
$$;

alter table public.agents
  add constraint agents_status_check
  check (status in ('unpaired', 'online', 'offline', 'expired')) not valid;
alter table public.agents validate constraint agents_status_check;

-- A camera relationship is one-to-one at the database layer, not only in RPC
-- code. The partial index permits unassigned rooms.
do $$
begin
  if exists (
    select 1
      from public.rooms
     where camera_id is not null
     group by camera_id
    having count(*) > 1
  ) then
    raise exception 'preflight: one or more cameras are assigned to multiple rooms';
  end if;
  if exists (
    select 1
      from public.rooms r
      join public.cameras c on c.id = r.camera_id
     where r.camera_id is not null
       and r.organization_id is distinct from c.organization_id
  ) then
    raise exception 'preflight: a room references a camera from another organization';
  end if;
  if exists (
    select 1
      from public.rooms r
     where r.camera_id is not null
       and lower(r.name) in ('unassigned', 'receiving')
  ) then
    raise exception 'preflight: a reserved room has a camera assignment';
  end if;
end;
$$;

create unique index if not exists rooms_camera_id_unique
  on public.rooms (camera_id)
  where camera_id is not null;

alter table public.cameras
  add constraint cameras_id_organization_id_key
  unique (id, organization_id);

-- Monitoring sends full camera frames to Roboflow's hosted inference service.
-- Persist the administrator's explicit acknowledgement at the authoritative
-- activation seam so a direct RPC caller cannot bypass the web checkbox.
alter table public.cameras
  add column frame_egress_acknowledged_at timestamptz,
  add column frame_egress_acknowledged_by uuid;

-- Existing agent cameras have never passed the explicit hosted-frame
-- acknowledgement added below. Pause them safely; setup can reactivate them
-- after a manager reviews the disclosure. No rows or historical results are
-- deleted.
update public.cameras
   set status = 'paused'
 where agent_ref is not null
   and status = 'active'
   and (
     frame_egress_acknowledged_at is null
     or frame_egress_acknowledged_by is null
   );

alter table public.rooms
  add constraint rooms_camera_same_organization_fkey
  foreign key (camera_id, organization_id)
  references public.cameras (id, organization_id)
  on delete set null (camera_id)
  not valid;
alter table public.rooms validate constraint rooms_camera_same_organization_fkey;

alter table public.rooms
  add constraint rooms_reserved_camera_check
  check (
    camera_id is null
    or lower(name) not in ('unassigned', 'receiving')
  ) not valid;
alter table public.rooms validate constraint rooms_reserved_camera_check;

-- Capture provenance is immutable. Review and automatic inventory writes use
-- this room even if the physical camera is moved before a buffered result arrives.
alter table public.inference_results
  add column source_room_id uuid;
create index inference_results_source_room_id_idx
  on public.inference_results (source_room_id);

-- The UUID intentionally is not a foreign key: deleting a room must not rewrite
-- historical provenance. Legacy rows remain NULL because the camera's current
-- room cannot prove where an older frame was captured; the UI makes them
-- explicitly reject-only.

-- Older pending rows predate immutable edit indices. Bind every stored delta to
-- its original array position once, before authenticated writes become RPC-only.
update public.inference_results ir
   set pending_deltas = (
     select coalesce(
       jsonb_agg(
         case
           when jsonb_typeof(entry.value) = 'object' then
             (entry.value - 'source_index')
             || jsonb_build_object('source_index', entry.ordinality - 1)
           else entry.value
         end
         order by entry.ordinality
       ),
       '[]'::jsonb
     )
       from jsonb_array_elements(ir.pending_deltas)
         with ordinality as entry(value, ordinality)
   )
 where ir.status = 'needs_review'
   and jsonb_typeof(ir.pending_deltas) = 'array';

-- Review decisions are SECURITY DEFINER RPCs with capability, organization,
-- row-lock, provenance, and idempotency checks. Direct tenant UPDATE would let
-- a caller rewrite those protected inputs before approval.
drop policy if exists inference_results_update on public.inference_results;
drop policy if exists agents_update on public.agents;

-- Staff are read-only for camera/location configuration. Service-role writers
-- continue to bypass RLS; authenticated setup must pass the admin predicate.
drop policy if exists cameras_insert on public.cameras;
create policy cameras_insert on public.cameras
  for insert to authenticated
  with check (
    organization_id = (select public.current_organization_id())
    and (select public.is_owner_or_manager())
    and (
      (
        status = 'active'
        and connection_type in ('webcam', 'phone')
        and frame_egress_acknowledged_at is not null
        and frame_egress_acknowledged_by = auth.uid()
      )
      or (
        status <> 'active'
        and frame_egress_acknowledged_at is null
        and frame_egress_acknowledged_by is null
      )
    )
  );

drop policy if exists cameras_update on public.cameras;
create policy cameras_update on public.cameras
  for update to authenticated
  using (
    organization_id = (select public.current_organization_id())
    and (select public.is_owner_or_manager())
  )
  with check (
    organization_id = (select public.current_organization_id())
    and (select public.is_owner_or_manager())
  );

drop policy if exists cameras_delete on public.cameras;

drop policy if exists rooms_insert on public.rooms;
create policy rooms_insert on public.rooms
  for insert to authenticated
  with check (
    organization_id = (select public.current_organization_id())
    and (select public.is_owner_or_manager())
  );

drop policy if exists rooms_update on public.rooms;
create policy rooms_update on public.rooms
  for update to authenticated
  using (
    organization_id = (select public.current_organization_id())
    and (select public.is_owner_or_manager())
  )
  with check (
    organization_id = (select public.current_organization_id())
    and (select public.is_owner_or_manager())
  );

-- Room deletion moves inventory and pauses/detaches any camera in one
-- lock-ordered transaction. Authenticated callers must use delete_room.
drop policy if exists rooms_delete on public.rooms;

-- Authenticated callers must use the lock-ordered RPCs below. RLS alone cannot
-- compare OLD and NEW camera_id values, so this trigger closes the direct-DML
-- bypass while service-role maintenance retains its explicit trust boundary.
create or replace function public.guard_room_camera_assignment()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_changed boolean :=
    case
      when tg_op = 'INSERT' then new.camera_id is not null
      else new.camera_id is distinct from old.camera_id
    end;
begin
  if v_changed and auth.role() = 'authenticated' then
    if coalesce(current_setting('procuremate.camera_assignment_rpc', true), '') <> '1' then
      raise exception 'forbidden: camera assignment must use the camera setup workflow';
    end if;
    -- One-shot authorization: a successful RPC cannot leave a transaction-wide
    -- flag behind for a later direct DML statement.
    perform set_config('procuremate.camera_assignment_rpc', '', true);
  end if;
  return new;
end;
$$;

drop trigger if exists guard_room_camera_assignment_insert on public.rooms;
create trigger guard_room_camera_assignment_insert
before insert on public.rooms
for each row execute function public.guard_room_camera_assignment();

drop trigger if exists guard_room_camera_assignment_update on public.rooms;
create trigger guard_room_camera_assignment_update
before update of camera_id on public.rooms
for each row execute function public.guard_room_camera_assignment();

create or replace function public.guard_camera_activation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.role() = 'authenticated' then
    if tg_op = 'INSERT' then
      if new.status = 'active'
         and (
           new.connection_type not in ('webcam', 'phone')
           or new.frame_egress_acknowledged_at is null
           or new.frame_egress_acknowledged_by is distinct from auth.uid()
         ) then
        raise exception 'forbidden: active camera creation requires hosted-frame acknowledgement';
      end if;
      if new.status = 'active' then
        -- The actor proves acknowledgement by supplying its own auth.uid();
        -- the database owns the immutable audit timestamp.
        new.frame_egress_acknowledged_at := now();
      end if;
    elsif (
      (new.status = 'active' and new.status is distinct from old.status)
      or new.frame_egress_acknowledged_at
           is distinct from old.frame_egress_acknowledged_at
      or new.frame_egress_acknowledged_by
           is distinct from old.frame_egress_acknowledged_by
    ) then
      if coalesce(current_setting('procuremate.camera_activation_rpc', true), '') <> '1' then
        raise exception 'forbidden: camera activation must use the camera setup workflow';
      end if;
      -- One-shot authorization prevents later direct DML in the same
      -- transaction from mutating the acknowledgement audit.
      perform set_config('procuremate.camera_activation_rpc', '', true);
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists guard_camera_activation_insert on public.cameras;
create trigger guard_camera_activation_insert
before insert on public.cameras
for each row execute function public.guard_camera_activation();

drop trigger if exists guard_camera_activation_update on public.cameras;
drop trigger if exists guard_camera_activation on public.cameras;
create trigger guard_camera_activation_update
before update of status, frame_egress_acknowledged_at,
  frame_egress_acknowledged_by on public.cameras
for each row execute function public.guard_camera_activation();

-- Preserve the legacy assignment seam for existing callers, but give it the
-- same admin and reserved-room boundary as atomic activation.
create or replace function public.set_room_camera(p_id uuid, p_camera_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_org uuid := public.current_organization_id();
  v_existing_camera uuid;
begin
  if v_org is null or public.is_owner_or_manager() is not true then
    raise exception 'forbidden: admin access required to assign cameras';
  end if;

  select r.camera_id
    into v_existing_camera
    from public.rooms r
   where r.id = p_id
     and r.organization_id = v_org;
  if not found then
    raise exception 'forbidden: room not found in org';
  end if;

  -- Every writer that can touch both relations takes camera locks before room
  -- locks. A detach first observes the current camera, locks it, then rechecks
  -- the room after locking so a concurrent reassignment fails instead of
  -- pausing or clearing the wrong camera.
  if p_camera_id is not null then
    perform 1
      from public.cameras c
     where c.id = p_camera_id
       and c.organization_id = v_org
     for update;
    if not found then
      raise exception 'forbidden: camera not found in org';
    end if;
  elsif v_existing_camera is not null then
    perform 1
      from public.cameras c
     where c.id = v_existing_camera
       and c.organization_id = v_org
     for update;
    if not found then
      raise exception 'conflict: assigned camera is unavailable';
    end if;
  end if;

  perform 1
    from public.rooms r
   where r.organization_id = v_org
     and (
       r.id = p_id
       or (p_camera_id is not null and r.camera_id = p_camera_id)
     )
   order by r.id
   for update;

  if not exists (
    select 1
      from public.rooms r
     where r.id = p_id
       and r.organization_id = v_org
  ) then
    raise exception 'conflict: room is no longer available';
  end if;

  if p_camera_id is null and exists (
    select 1
      from public.rooms r
     where r.id = p_id
       and r.organization_id = v_org
       and r.camera_id is distinct from v_existing_camera
  ) then
    raise exception 'conflict: camera assignment changed; retry';
  end if;

  if p_camera_id is not null and exists (
    select 1
      from public.rooms r
     where r.id = p_id
       and r.organization_id = v_org
       and lower(r.name) in ('unassigned', 'receiving')
  ) then
    raise exception 'forbidden: a camera cannot be assigned to a reserved room';
  end if;

  if p_camera_id is not null and exists (
    select 1
      from public.rooms r
     where r.id = p_id
       and r.organization_id = v_org
       and r.camera_id is not null
       and r.camera_id <> p_camera_id
  ) then
    raise exception 'conflict: room already has a different camera';
  end if;

  if p_camera_id is not null then
    perform set_config('procuremate.camera_assignment_rpc', '1', true);
    update public.rooms
       set camera_id = null
     where organization_id = v_org
       and camera_id = p_camera_id
       and id <> p_id;
    perform set_config('procuremate.camera_assignment_rpc', '', true);
  elsif v_existing_camera is not null then
    update public.cameras
       set status = 'paused'
     where id = v_existing_camera
       and organization_id = v_org
       and status is distinct from 'paused';
  end if;

  perform set_config('procuremate.camera_assignment_rpc', '1', true);
  update public.rooms
     set camera_id = p_camera_id
   where id = p_id
     and organization_id = v_org
     and camera_id is distinct from p_camera_id;
  perform set_config('procuremate.camera_assignment_rpc', '', true);
end;
$$;

revoke execute on function public.set_room_camera(uuid, uuid)
  from public, anon;
grant execute on function public.set_room_camera(uuid, uuid)
  to authenticated;

-- One short transaction changes both cloud camera state and its room. The
-- camera's existing agent_ref is authoritative: activation never claims or
-- reassigns a camera from another helper.
drop function if exists public.activate_camera_for_room(uuid, uuid, text);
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

  -- Lock the target and any previous assignment in UUID order after the camera
  -- row, matching set_room_camera's lock order.
  perform 1
    from public.rooms r
   where r.organization_id = v_org
     and (r.id = p_room_id or r.camera_id = p_camera_id)
   order by r.id
   for update;

  if not exists (
    select 1
      from public.rooms r
     where r.id = p_room_id
       and r.organization_id = v_org
  ) then
    raise exception 'forbidden: room not found in org';
  end if;
  if exists (
    select 1
      from public.rooms r
     where r.id = p_room_id
       and r.organization_id = v_org
       and lower(r.name) in ('unassigned', 'receiving')
  ) then
    raise exception 'forbidden: a camera cannot be assigned to a reserved room';
  end if;
  if exists (
    select 1
      from public.rooms r
     where r.id = p_room_id
       and r.organization_id = v_org
       and r.camera_id is not null
       and r.camera_id <> p_camera_id
  ) then
    raise exception 'conflict: room already has a different camera';
  end if;

  perform set_config('procuremate.camera_assignment_rpc', '1', true);
  update public.rooms
     set camera_id = null
   where organization_id = v_org
     and camera_id = p_camera_id
     and id <> p_room_id;
  perform set_config('procuremate.camera_assignment_rpc', '', true);

  perform set_config('procuremate.camera_assignment_rpc', '1', true);
  update public.rooms
     set camera_id = p_camera_id
   where id = p_room_id
     and organization_id = v_org
     and camera_id is distinct from p_camera_id;
  perform set_config('procuremate.camera_assignment_rpc', '', true);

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

revoke execute on function public.activate_camera_for_room(uuid, uuid, text, boolean)
  from public, anon;
grant execute on function public.activate_camera_for_room(uuid, uuid, text, boolean)
  to authenticated;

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
     and r.camera_id = p_camera_id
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

revoke execute on function public.resume_camera_monitoring(uuid)
  from public, anon;
grant execute on function public.resume_camera_monitoring(uuid)
  to authenticated;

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
     and r.camera_id = p_camera_id
   order by r.id
   for update;

  perform set_config('procuremate.camera_assignment_rpc', '1', true);
  update public.rooms
     set camera_id = null
   where organization_id = v_org
     and camera_id = p_camera_id;
  perform set_config('procuremate.camera_assignment_rpc', '', true);

  delete from public.cameras
   where id = p_camera_id
     and organization_id = v_org;
end;
$$;

revoke execute on function public.delete_camera_safely(uuid)
  from public, anon;
grant execute on function public.delete_camera_safely(uuid)
  to authenticated;

-- Delete a room without leaving an active camera orphaned. Every competing
-- camera/review path uses camera -> room -> inventory lock order.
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
  v_camera uuid;
  v_locked_camera uuid;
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

  select r.camera_id
    into v_camera
    from public.rooms r
   where r.id = p_id
     and r.organization_id = v_org;
  if not found then
    raise exception 'forbidden: room not found in org';
  end if;

  if v_camera is not null then
    perform 1
      from public.cameras c
     where c.id = v_camera
       and c.organization_id = v_org
     for update;
    if not found then
      raise exception 'conflict: assigned camera is unavailable';
    end if;
  end if;

  select r.name, r.camera_id
    into v_room_name, v_locked_camera
    from public.rooms r
   where r.id = p_id
     and r.organization_id = v_org
   for update;
  if not found then
    raise exception 'conflict: room is no longer available';
  end if;
  if v_locked_camera is distinct from v_camera then
    raise exception 'conflict: camera assignment changed; retry';
  end if;
  if lower(v_room_name) = 'unassigned' then
    raise exception 'forbidden: the Unassigned room cannot be deleted';
  end if;
  if lower(v_room_name) = 'receiving' then
    raise exception 'forbidden: the Receiving room cannot be deleted';
  end if;

  if v_camera is not null then
    update public.cameras
       set status = 'paused'
     where id = v_camera
       and organization_id = v_org
       and status is distinct from 'paused';

    perform set_config('procuremate.camera_assignment_rpc', '1', true);
    update public.rooms
       set camera_id = null
     where id = p_id
       and organization_id = v_org
       and camera_id = v_camera;
    perform set_config('procuremate.camera_assignment_rpc', '', true);
  end if;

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

revoke execute on function public.delete_room(uuid)
  from public, anon;
grant execute on function public.delete_room(uuid)
  to authenticated;

-- Replace the organization-wide matcher with the single room-aware contract.
drop function if exists public.match_inventory_item(uuid, text);

create or replace function public.match_inventory_item(
  p_org uuid,
  p_room uuid,
  p_name text,
  out item_id uuid,
  out score numeric,
  out ambiguous boolean
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_norm text := btrim(lower(coalesce(p_name, '')));
  v_exact_count integer;
  v_canon uuid;
  v_canon_count integer;
  v_top numeric;
  v_second numeric;
begin
  item_id := null;
  score := 0;
  ambiguous := false;

  if auth.role() <> 'service_role'
     and p_org is distinct from public.current_organization_id() then
    raise exception 'forbidden: org mismatch';
  end if;
  if not exists (
    select 1
      from public.rooms r
     where r.id = p_room
       and r.organization_id = p_org
       and lower(r.name) not in ('unassigned', 'receiving')
  ) then
    raise exception 'forbidden: invalid source room';
  end if;
  if v_norm = '' then
    return;
  end if;

  select count(*)
    into v_exact_count
    from public.inventory_items ii
   where ii.organization_id = p_org
     and ii.room_id = p_room
     and ii.removed_at is null
     and lower(ii.display_name) = v_norm;
  if v_exact_count = 1 then
    select ii.id
      into item_id
      from public.inventory_items ii
     where ii.organization_id = p_org
       and ii.room_id = p_room
       and ii.removed_at is null
       and lower(ii.display_name) = v_norm;
    score := 1.0;
    return;
  elsif v_exact_count > 1 then
    score := 1.0;
    ambiguous := true;
    return;
  end if;

  select c.id
    into v_canon
    from public.canonical_items c
   where lower(c.canonical_name) = v_norm
      or v_norm = any (
        select lower(alias_name)
          from unnest(c.alt_names) alias_name
      )
   order by c.id
   limit 1;
  if v_canon is not null then
    select count(*)
      into v_canon_count
      from public.inventory_items ii
     where ii.organization_id = p_org
       and ii.room_id = p_room
       and ii.removed_at is null
       and ii.canonical_item_id = v_canon;
    if v_canon_count = 1 then
      select ii.id
        into item_id
        from public.inventory_items ii
       where ii.organization_id = p_org
         and ii.room_id = p_room
         and ii.removed_at is null
         and ii.canonical_item_id = v_canon;
      score := 0.95;
      return;
    elsif v_canon_count > 1 then
      score := 0.95;
      ambiguous := true;
      return;
    end if;
  end if;

  select candidate.id, candidate.similarity_score
    into item_id, v_top
    from (
      select
        ii.id,
        extensions.similarity(lower(ii.display_name), v_norm) as similarity_score,
        ii.quantity_on_hand
      from public.inventory_items ii
      where ii.organization_id = p_org
        and ii.room_id = p_room
        and ii.removed_at is null
        and (
          lower(ii.display_name) like '%' || v_norm || '%'
          or extensions.similarity(lower(ii.display_name), v_norm) >= 0.25
        )
      order by similarity_score desc, ii.quantity_on_hand desc, ii.id
      limit 1
    ) candidate;
  if item_id is null then
    return;
  end if;
  score := v_top;

  select max(candidate.similarity_score)
    into v_second
    from (
      select extensions.similarity(
        lower(ii.display_name),
        v_norm
      ) as similarity_score
      from public.inventory_items ii
      where ii.organization_id = p_org
        and ii.room_id = p_room
        and ii.removed_at is null
        and ii.id <> item_id
        and (
          lower(ii.display_name) like '%' || v_norm || '%'
          or extensions.similarity(lower(ii.display_name), v_norm) >= 0.25
        )
    ) candidate;
  if v_second is not null and (v_top - v_second) < 0.05 then
    ambiguous := true;
  end if;
end;
$$;

revoke execute on function public.match_inventory_item(uuid, uuid, text)
  from public, anon, authenticated;
grant execute on function public.match_inventory_item(uuid, uuid, text)
  to service_role;

-- Automatic gate: preserve FOR UPDATE, pending/terminal status idempotency,
-- non-zero quantities, match-strength checks, and corroboration. The only new
-- authority is the room derived from inference_results.camera_id.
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
  c_strong constant numeric := 0.6;
  v_status text := 'approved';
  v_deltas jsonb;
  v_d jsonb;
  v_item uuid;
  v_qty integer;
  v_user_conf boolean;
  v_class text;
  v_from_match boolean;
  v_match_score numeric;
  v_match_ambig boolean;
  v_pending jsonb := '[]'::jsonb;
  v_ready jsonb := '[]'::jsonb;
  v_change uuid;
  v_source_index integer;
begin
  if v_is_service then
    select ir.organization_id, ir.camera_id, ir.source_room_id, ir.deltas, ir.status
      into v_org, v_camera, v_room, v_deltas, v_status_existing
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
    select ir.camera_id, ir.source_room_id, ir.deltas, ir.status
      into v_camera, v_room, v_deltas, v_status_existing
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

  -- The capture room is persisted at lease creation. A later camera move must
  -- not redirect this result to the camera's new room.
  perform 1
    from public.cameras c
   where c.id = v_camera
     and c.organization_id = v_org
   for update;
  if not found then
    update public.inference_results
       set status = 'needs_review',
           pending_deltas = coalesce(v_deltas, '[]'::jsonb),
           reviewed_by = case when v_is_service then reviewed_by else auth.uid() end,
           reviewed_at = case when v_is_service then reviewed_at else now() end
     where id = p_result;
    return;
  end if;

  select r.id
    into v_room
    from public.rooms r
   where r.organization_id = v_org
     and r.id = v_room
     and lower(r.name) not in ('unassigned', 'receiving')
   for update;
  if not found then
    update public.inference_results
       set status = 'needs_review',
           pending_deltas = coalesce(v_deltas, '[]'::jsonb),
           reviewed_by = case when v_is_service then reviewed_by else auth.uid() end,
           reviewed_at = case when v_is_service then reviewed_at else now() end
     where id = p_result;
    return;
  end if;

  for v_d, v_source_index in
    select value, (ordinality - 1)::integer
      from jsonb_array_elements(coalesce(v_deltas, '[]'::jsonb))
      with ordinality
  loop
    v_d := v_d || jsonb_build_object('source_index', v_source_index);
    v_from_match := false;
    v_match_score := null;
    v_match_ambig := false;
    begin
      v_item := nullif(v_d->>'inventory_item_id', '')::uuid;
      v_qty := nullif(v_d->>'quantity', '')::integer;
      v_user_conf := coalesce((v_d->>'user_confirmed')::boolean, false);
      v_class := nullif(v_d->>'class_name', '');
    exception when others then
      raise warning 'apply_inference_result %: delta parse failed: %', p_result, sqlerrm;
      v_status := 'needs_review';
      v_pending := v_pending || v_d;
      continue;
    end;

    if v_item is null and v_class is not null then
      select matched.item_id, matched.score, matched.ambiguous
        into v_item, v_match_score, v_match_ambig
        from public.match_inventory_item(v_org, v_room, v_class) matched;
      if v_item is not null then
        v_from_match := true;
        v_d := v_d || jsonb_build_object(
          'matched', true,
          'match_score', v_match_score,
          'match_ambiguous', v_match_ambig
        );
        if not v_match_ambig then
          v_d := jsonb_set(v_d, '{inventory_item_id}', to_jsonb(v_item::text));
        else
          v_item := null;
        end if;
      end if;
    end if;

    if v_item is null or v_qty is null or v_qty = 0 then
      v_status := 'needs_review';
      v_pending := v_pending || v_d;
      continue;
    end if;

    if v_from_match
       and (v_match_ambig or coalesce(v_match_score, 0) < c_strong) then
      v_status := 'needs_review';
      v_pending := v_pending || v_d;
      continue;
    end if;

    if v_user_conf then
      v_ready := v_ready || v_d;
    else
      v_status := 'needs_review';
      v_pending := v_pending || v_d;
    end if;
  end loop;

  -- Detector order is not a safe row-lock order. Resolve first, then lock every
  -- candidate inventory row by UUID before applying any delta.
  perform 1
    from public.inventory_items ii
   where ii.id in (
     select distinct (value->>'inventory_item_id')::uuid
       from jsonb_array_elements(v_ready)
   )
     and ii.organization_id = v_org
     and ii.room_id = v_room
     and ii.removed_at is null
   order by ii.id
   for update;

  for v_d in
    select value
      from jsonb_array_elements(v_ready)
     order by (value->>'inventory_item_id')::uuid
  loop
    v_item := (v_d->>'inventory_item_id')::uuid;
    v_qty := (v_d->>'quantity')::integer;

    if not exists (
      select 1
        from public.inventory_items ii
       where ii.id = v_item
         and ii.organization_id = v_org
         and ii.room_id = v_room
         and ii.removed_at is null
    ) then
      v_status := 'needs_review';
      v_pending := v_pending || v_d;
      continue;
    end if;

    begin
      v_change := public.apply_inventory_change(
        v_org,
        v_item,
        v_qty,
        'camera',
        null::uuid,
        jsonb_build_object(
          'kind', 'vision_verified',
          'camera_id', v_camera,
          'room_id', v_room,
          'inference_result_id', p_result
        )::text,
        case when v_is_service then null else auth.uid() end
      );
      update public.inventory_changes
         set inference_result_id = p_result
       where id = v_change;
    exception when others then
      raise warning 'apply_inference_result %: verified apply failed: %',
        p_result, sqlerrm;
      v_status := 'needs_review';
      v_pending := v_pending || v_d;
    end;
  end loop;

  update public.inference_results
     set status = v_status,
         pending_deltas = case
           when v_status = 'needs_review' then v_pending
           else null
         end,
         reviewed_by = case when v_is_service then reviewed_by else auth.uid() end,
         reviewed_at = case when v_is_service then reviewed_at else now() end
   where id = p_result;
end;
$$;

revoke execute on function public.apply_inference_result(uuid)
  from public, anon, authenticated;
grant execute on function public.apply_inference_result(uuid)
  to service_role;

create or replace function public.approve_inference_result(p_result uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_org uuid := public.current_organization_id();
  v_camera uuid;
  v_room uuid;
  v_status_existing text;
  v_pending jsonb;
  v_d jsonb;
  v_item uuid;
  v_qty integer;
  v_change uuid;
begin
  if public.role_has_capability(auth.uid(), 'vision.accept') is not true then
    raise exception 'forbidden: capability';
  end if;
  select ir.camera_id, ir.source_room_id, ir.status, ir.pending_deltas
    into v_camera, v_room, v_status_existing, v_pending
    from public.inference_results ir
   where ir.id = p_result
     and ir.organization_id = v_org
   for update;
  if not found then
    raise exception 'forbidden: result not in org';
  end if;
  if v_status_existing is distinct from 'needs_review' then
    raise exception 'conflict: result not awaiting review';
  end if;

  perform 1
    from public.cameras c
   where c.id = v_camera
     and c.organization_id = v_org
   for update;
  if not found then
    raise exception 'conflict: result source camera unavailable';
  end if;

  select r.id
    into v_room
    from public.rooms r
   where r.organization_id = v_org
     and r.id = v_room
     and lower(r.name) not in ('unassigned', 'receiving')
   for update;
  if not found then
    raise exception 'conflict: result source room unavailable';
  end if;

  if jsonb_typeof(coalesce(v_pending, '[]'::jsonb)) <> 'array' then
    raise exception 'invalid: approval items must be an array';
  end if;

  -- Validate and lock every inventory row in deterministic UUID order before
  -- applying any delta, so malformed input cannot produce a partial approval.
  for v_d in
    select value
      from jsonb_array_elements(coalesce(v_pending, '[]'::jsonb))
     order by value->>'inventory_item_id'
  loop
    begin
      v_item := nullif(v_d->>'inventory_item_id', '')::uuid;
      v_qty := nullif(v_d->>'quantity', '')::integer;
    exception when others then
      raise exception 'invalid: approval item requires a valid inventory item and quantity';
    end;
    if v_item is null
       or v_qty is null
       or v_qty = 0
       or abs(v_qty::bigint) > 1000000 then
      raise exception 'invalid: approval item requires a non-zero quantity';
    end if;
    perform 1
      from public.inventory_items ii
     where ii.id = v_item
       and ii.organization_id = v_org
       and ii.room_id = v_room
       and ii.removed_at is null
     for update;
    if not found then
      raise exception 'forbidden: inventory item not in source room';
    end if;
  end loop;

  for v_d in
    select value
      from jsonb_array_elements(coalesce(v_pending, '[]'::jsonb))
     order by value->>'inventory_item_id'
  loop
    v_item := (v_d->>'inventory_item_id')::uuid;
    v_qty := (v_d->>'quantity')::integer;
    v_change := public.apply_inventory_change(
      v_org,
      v_item,
      v_qty,
      'camera',
      null::uuid,
      jsonb_build_object(
        'kind', 'vision_verified',
        'camera_id', v_camera,
        'room_id', v_room,
        'inference_result_id', p_result
      )::text,
      auth.uid()
    );
    update public.inventory_changes
       set inference_result_id = p_result
     where id = v_change;
  end loop;

  update public.inference_results
     set status = 'approved',
         pending_deltas = null,
         reviewed_by = auth.uid(),
         reviewed_at = now()
   where id = p_result;
end;
$$;

revoke execute on function public.approve_inference_result(uuid)
  from public, anon;
grant execute on function public.approve_inference_result(uuid)
  to authenticated;

create or replace function public.approve_inference_result_items(
  p_result uuid,
  p_items jsonb
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_org uuid := public.current_organization_id();
  v_camera uuid;
  v_room uuid;
  v_status_existing text;
  v_pending jsonb;
  v_d jsonb;
  v_original jsonb;
  v_item uuid;
  v_original_item uuid;
  v_qty integer;
  v_original_qty integer;
  v_source_index integer;
  v_change uuid;
begin
  if public.role_has_capability(auth.uid(), 'vision.accept') is not true then
    raise exception 'forbidden: capability';
  end if;
  select ir.camera_id, ir.source_room_id, ir.status, ir.pending_deltas
    into v_camera, v_room, v_status_existing, v_pending
    from public.inference_results ir
   where ir.id = p_result
     and ir.organization_id = v_org
   for update;
  if not found then
    raise exception 'forbidden: result not in org';
  end if;
  if v_status_existing is distinct from 'needs_review' then
    raise exception 'conflict: result not awaiting review';
  end if;

  perform 1
    from public.cameras c
   where c.id = v_camera
     and c.organization_id = v_org
   for update;
  if not found then
    raise exception 'conflict: result source camera unavailable';
  end if;

  select r.id
    into v_room
    from public.rooms r
   where r.organization_id = v_org
     and r.id = v_room
     and lower(r.name) not in ('unassigned', 'receiving')
   for update;
  if not found then
    raise exception 'conflict: result source room unavailable';
  end if;

  if jsonb_typeof(coalesce(v_pending, '[]'::jsonb)) <> 'array'
     or p_items is null
     or jsonb_typeof(p_items) <> 'array' then
    raise exception 'invalid: approval items must be an array';
  end if;
  if jsonb_array_length(p_items) = 0
     or jsonb_array_length(p_items) <> jsonb_array_length(v_pending) then
    raise exception 'invalid: approval must include exactly one edit per detected item';
  end if;

  -- Every submitted edit is bound to one immutable source delta. Reviewers may
  -- select an item for an unresolved match and adjust magnitude, but cannot add,
  -- omit, duplicate, reorder into ambiguity, or reverse a detected direction.
  for v_d in
    select value
      from jsonb_array_elements(coalesce(p_items, '[]'::jsonb))
     order by value->>'source_index'
  loop
    begin
      v_source_index := nullif(v_d->>'source_index', '')::integer;
      v_item := nullif(v_d->>'inventory_item_id', '')::uuid;
      v_qty := nullif(v_d->>'quantity', '')::integer;
    exception when others then
      raise exception
        'invalid: approval item requires a valid source index, inventory item, and quantity';
    end;
    if v_source_index is null
       or v_source_index < 0
       or v_source_index > 499
       or v_item is null
       or v_qty is null
       or v_qty = 0
       or abs(v_qty::bigint) > 1000000 then
      raise exception 'invalid: approval item requires a non-zero quantity';
    end if;

    if (
      select count(*)
        from jsonb_array_elements(p_items) as submitted(value)
       where nullif(value->>'source_index', '')::integer = v_source_index
    ) <> 1 then
      raise exception 'invalid: each detected item must be edited exactly once';
    end if;

    if (
      select count(*)
        from jsonb_array_elements(v_pending) as pending(value)
       where nullif(value->>'source_index', '')::integer = v_source_index
    ) <> 1 then
      raise exception 'invalid: submitted edit does not match one pending detection';
    end if;
    select value
      into v_original
      from jsonb_array_elements(v_pending) as pending(value)
     where nullif(value->>'source_index', '')::integer = v_source_index;
    begin
      if nullif(v_original->>'source_index', '')::integer is distinct from v_source_index then
        raise exception 'invalid: pending detection index mismatch';
      end if;
      v_original_item := nullif(v_original->>'inventory_item_id', '')::uuid;
      v_original_qty := nullif(v_original->>'quantity', '')::integer;
    exception when others then
      raise exception 'invalid: pending detection is malformed';
    end;
    if v_original_qty is null
       or v_original_qty = 0
       or sign(v_original_qty) is distinct from sign(v_qty) then
      raise exception 'invalid: approval cannot reverse the detected direction';
    end if;
    if v_original_item is not null and v_item is distinct from v_original_item then
      raise exception 'invalid: a resolved detection cannot be changed to another item';
    end if;

    perform 1
      from public.inventory_items ii
     where ii.id = v_item
       and ii.organization_id = v_org
       and ii.room_id = v_room
       and ii.removed_at is null
     for update;
    if not found then
      raise exception 'forbidden: inventory item not in source room';
    end if;
  end loop;

  for v_d in
    select value
      from jsonb_array_elements(coalesce(p_items, '[]'::jsonb))
     order by (value->>'source_index')::integer
  loop
    v_item := (v_d->>'inventory_item_id')::uuid;
    v_qty := (v_d->>'quantity')::integer;
    v_change := public.apply_inventory_change(
      v_org,
      v_item,
      v_qty,
      'camera',
      null::uuid,
      jsonb_build_object(
        'kind', 'vision_verified',
        'camera_id', v_camera,
        'room_id', v_room,
        'inference_result_id', p_result
      )::text,
      auth.uid()
    );
    update public.inventory_changes
       set inference_result_id = p_result
     where id = v_change;
  end loop;

  update public.inference_results
     set status = 'approved',
         pending_deltas = null,
         reviewed_by = auth.uid(),
         reviewed_at = now()
   where id = p_result;
end;
$$;

revoke execute on function public.approve_inference_result_items(uuid, jsonb)
  from public, anon;
grant execute on function public.approve_inference_result_items(uuid, jsonb)
  to authenticated;

notify pgrst, 'reload schema';
