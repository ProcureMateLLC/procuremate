-- =============================================================================
-- Location System v2 — Stage 7: building/room reorder + move-room-to-building.
-- (docs/specs/location-system-v2.md — "Stage 7 extras" outstanding item.)
--
-- The sort_order columns already exist (0077). These RPCs let the management page
-- persist an admin-chosen ordering, and move a room from one building to another
-- (the "move" half of the room disposition control — delete is the other half).
-- All are tenant-guarded and admin gating lives in the API routes.
-- =============================================================================

-- reorder_buildings — set sort_order to each building's position in p_ids. Every
-- id must belong to the caller's org (no cross-tenant reordering).
create or replace function reorder_buildings(p_ids uuid[])
returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid := current_organization_id(); i int;
begin
  if v_org is null then raise exception 'forbidden: no organization context'; end if;
  if exists (
    select 1 from unnest(p_ids) as x(id)
     where not exists (
       select 1 from locations l where l.id = x.id and l.organization_id = v_org
     )
  ) then
    raise exception 'forbidden: a location was not found in org';
  end if;
  for i in 1 .. coalesce(array_length(p_ids, 1), 0) loop
    update locations set sort_order = i
     where id = p_ids[i] and organization_id = v_org;
  end loop;
end $$;

-- reorder_rooms — set sort_order to each room's position in p_ids (the caller
-- passes one building's rooms in the desired order). Every id must be in the org.
create or replace function reorder_rooms(p_ids uuid[])
returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid := current_organization_id(); i int;
begin
  if v_org is null then raise exception 'forbidden: no organization context'; end if;
  if exists (
    select 1 from unnest(p_ids) as x(id)
     where not exists (
       select 1 from rooms r where r.id = x.id and r.organization_id = v_org
     )
  ) then
    raise exception 'forbidden: a room was not found in org';
  end if;
  for i in 1 .. coalesce(array_length(p_ids, 1), 0) loop
    update rooms set sort_order = i
     where id = p_ids[i] and organization_id = v_org;
  end loop;
end $$;

-- move_room_to_building — relocate a room into another building in the same org.
-- The reserved Unassigned room is pinned. A name collision in the destination is
-- rejected (rooms are unique by name within a building).
create or replace function move_room_to_building(p_room uuid, p_building uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid := current_organization_id(); v_name text;
begin
  if v_org is null then raise exception 'forbidden: no organization context'; end if;
  select name into v_name from rooms where id = p_room and organization_id = v_org;
  if v_name is null then raise exception 'forbidden: room not found in org'; end if;
  if lower(v_name) = 'unassigned' then
    raise exception 'forbidden: the Unassigned room cannot be moved';
  end if;
  if not exists (select 1 from locations where id = p_building and organization_id = v_org) then
    raise exception 'forbidden: location not found in org';
  end if;
  if exists (
    select 1 from rooms
     where location_id = p_building and lower(name) = lower(v_name) and id <> p_room
  ) then
    raise exception 'invalid: a room with that name already exists in this location';
  end if;
  update rooms set location_id = p_building where id = p_room and organization_id = v_org;
end $$;

revoke all on function reorder_buildings(uuid[]) from public, anon;
revoke all on function reorder_rooms(uuid[]) from public, anon;
revoke all on function move_room_to_building(uuid, uuid) from public, anon;
grant execute on function reorder_buildings(uuid[]) to authenticated;
grant execute on function reorder_rooms(uuid[]) to authenticated;
grant execute on function move_room_to_building(uuid, uuid) to authenticated;
