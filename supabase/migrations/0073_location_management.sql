-- =============================================================================
-- Location management RPCs (Location Spec v1 §5.4) — add / rename / delete a
-- location and assign a camera to it. The §5.4 management surface that the
-- first sprint left as a placeholder is now real.
--
-- All four are SECURITY DEFINER and tenant-guarded via current_organization_id()
-- (see the security_definer_rpc_pattern), so a caller can only touch their own
-- facility's locations. The catch-all "Unassigned" location is protected: it
-- cannot be renamed or deleted, because it is the fallback home for legacy /
-- unscoped items (§2.4).
-- =============================================================================

-- ---------------------------------------------------------------------------
-- create_location — add a new named location to the caller's facility.
-- ---------------------------------------------------------------------------
create or replace function create_location(p_name text)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_org  uuid := current_organization_id();
  v_name text := trim(coalesce(p_name, ''));
  v_id   uuid;
begin
  if v_org is null then
    raise exception 'forbidden: no organization context';
  end if;
  if v_name = '' then
    raise exception 'invalid: location name required';
  end if;
  if lower(v_name) = 'unassigned' then
    raise exception 'invalid: "Unassigned" is a reserved location name';
  end if;
  if exists (
    select 1 from locations where organization_id = v_org and lower(name) = lower(v_name)
  ) then
    raise exception 'invalid: a location with that name already exists';
  end if;
  insert into locations (organization_id, name) values (v_org, v_name) returning id into v_id;
  return v_id;
end $$;

-- ---------------------------------------------------------------------------
-- rename_location — rename a real location (never the Unassigned fallback).
-- ---------------------------------------------------------------------------
create or replace function rename_location(p_id uuid, p_name text)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_org  uuid := current_organization_id();
  v_name text := trim(coalesce(p_name, ''));
begin
  if v_org is null then
    raise exception 'forbidden: no organization context';
  end if;
  if v_name = '' then
    raise exception 'invalid: location name required';
  end if;
  if lower(v_name) = 'unassigned' then
    raise exception 'invalid: "Unassigned" is a reserved location name';
  end if;
  if exists (
    select 1 from locations
     where id = p_id and organization_id = v_org and lower(name) = 'unassigned'
  ) then
    raise exception 'forbidden: the Unassigned location cannot be renamed';
  end if;
  if exists (
    select 1 from locations
     where organization_id = v_org and lower(name) = lower(v_name) and id <> p_id
  ) then
    raise exception 'invalid: a location with that name already exists';
  end if;
  update locations set name = v_name where id = p_id and organization_id = v_org;
  if not found then
    raise exception 'forbidden: location not found in org';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- delete_location — remove a location, reassigning any items it still holds to
-- the facility's Unassigned location first so nothing is orphaned (§2.4).
-- The Unassigned location itself cannot be deleted.
-- ---------------------------------------------------------------------------
create or replace function delete_location(p_id uuid)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_org        uuid := current_organization_id();
  v_unassigned uuid;
begin
  if v_org is null then
    raise exception 'forbidden: no organization context';
  end if;
  if not exists (select 1 from locations where id = p_id and organization_id = v_org) then
    raise exception 'forbidden: location not found in org';
  end if;
  if exists (
    select 1 from locations
     where id = p_id and organization_id = v_org and lower(name) = 'unassigned'
  ) then
    raise exception 'forbidden: the Unassigned location cannot be deleted';
  end if;

  v_unassigned := ensure_unassigned_location(v_org);
  update inventory_items
     set location_id = v_unassigned, last_updated_at = now()
   where organization_id = v_org and location_id = p_id;

  delete from locations where id = p_id and organization_id = v_org;
end $$;

-- ---------------------------------------------------------------------------
-- set_location_camera — assign (or clear, when p_camera_id is null) the camera
-- for a location. A camera maps to at most one location (§2.1: one camera per
-- location), so assigning it here detaches it from any other location first.
-- ---------------------------------------------------------------------------
create or replace function set_location_camera(p_id uuid, p_camera_id uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid := current_organization_id();
begin
  if v_org is null then
    raise exception 'forbidden: no organization context';
  end if;
  if not exists (select 1 from locations where id = p_id and organization_id = v_org) then
    raise exception 'forbidden: location not found in org';
  end if;
  if p_camera_id is not null then
    if not exists (select 1 from cameras where id = p_camera_id and organization_id = v_org) then
      raise exception 'forbidden: camera not found in org';
    end if;
    -- Keep the camera↔location mapping 1:1 — detach from any other location.
    update locations
       set camera_id = null
     where organization_id = v_org and camera_id = p_camera_id and id <> p_id;
  end if;
  update locations set camera_id = p_camera_id where id = p_id and organization_id = v_org;
end $$;

revoke all on function create_location(text) from public, anon;
revoke all on function rename_location(uuid, text) from public, anon;
revoke all on function delete_location(uuid) from public, anon;
revoke all on function set_location_camera(uuid, uuid) from public, anon;
grant execute on function create_location(text) to authenticated;
grant execute on function rename_location(uuid, text) to authenticated;
grant execute on function delete_location(uuid) to authenticated;
grant execute on function set_location_camera(uuid, uuid) to authenticated;
