-- 0103_set_room_camera_reject_unassigned.sql
-- Enforce the "no camera on the Unassigned room" invariant server-side.
--
-- The camera-connect UI hides the connect actions on the Unassigned room, but
-- that was UI-only: a hand-crafted /camera/connect?room=<unassigned-id> (or an
-- old link) could still bind a camera to the reserved catch-all room via
-- set_room_camera. The Unassigned room is a fallback bucket reused across items,
-- not a physical room, so a camera can't meaningfully belong to it.
--
-- Add the guard to set_room_camera (mirrors the reserved-name checks already in
-- rename_room/delete_room: lower(name) = 'unassigned'). Clearing an assignment
-- (p_camera_id IS NULL) stays allowed. Function signature/return are unchanged,
-- so no generated-type change. create-or-replace preserves the existing
-- execute grant to authenticated (migration 0077).

create or replace function set_room_camera(p_id uuid, p_camera_id uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid := current_organization_id();
begin
  if v_org is null then raise exception 'forbidden: no organization context'; end if;
  if not exists (select 1 from rooms where id = p_id and organization_id = v_org) then
    raise exception 'forbidden: room not found in org';
  end if;
  if p_camera_id is not null then
    -- A camera can't be assigned to the reserved Unassigned catch-all room.
    if exists (
      select 1 from rooms
       where id = p_id and organization_id = v_org and lower(name) = 'unassigned'
    ) then
      raise exception 'forbidden: a camera cannot be assigned to the Unassigned room';
    end if;
    if not exists (select 1 from cameras where id = p_camera_id and organization_id = v_org) then
      raise exception 'forbidden: camera not found in org';
    end if;
    update rooms set camera_id = null
     where organization_id = v_org and camera_id = p_camera_id and id <> p_id;
  end if;
  update rooms set camera_id = p_camera_id where id = p_id and organization_id = v_org;
end $$;
