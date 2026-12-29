-- =============================================================================
-- Location System v2 — Stage 1a: three-tier hierarchy Org → Location → Room.
--
--
-- The pre-existing `locations` table is really the ROOM tier: a camera attaches
-- to it, items are scoped to it (inventory_items.location_id), and par lives on
-- the item. The refined spec inserts a building tier ("Location") above it. So:
--
--   * `locations`  (old, room tier)        → renamed to `rooms`
--   * `inventory_items.location_id`        → renamed to `room_id`
--   * a NEW `locations` table               = buildings/sites (the "Location" tier)
--   * `rooms` gains location_id (its building) + sort_order
--
-- `rooms` keeps a denormalized organization_id so tenant RLS stays identical to
-- every other table (a room's org always equals its building's org). The Room↔
-- Camera 1:1 mapping and the reserved "Unassigned" room are preserved.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- 1. Move the old room-tier table out of the `locations` name.
-- ---------------------------------------------------------------------------
alter table locations rename to rooms;

alter index locations_org_idx rename to rooms_org_idx;
alter index locations_camera_idx rename to rooms_camera_idx;
-- The trigram index is renamed when 0075 was applied; guarantee it exists on
-- `rooms` regardless, so the re-pointed fuzzy-search RPCs never fall back to a
-- sequential scan on instances where 0075 was skipped.
alter index if exists locations_name_trgm rename to rooms_name_trgm;
create index if not exists rooms_name_trgm on rooms using gin (lower(name) gin_trgm_ops);
alter trigger trg_locations_updated_at on rooms rename to trg_rooms_updated_at;

alter policy "locations_select" on rooms rename to "rooms_select";
alter policy "locations_insert" on rooms rename to "rooms_insert";
alter policy "locations_update" on rooms rename to "rooms_update";
alter policy "locations_delete" on rooms rename to "rooms_delete";

-- The item→room foreign key column.
alter table inventory_items rename column location_id to room_id;
alter index inventory_items_location_idx rename to inventory_items_room_idx;

-- ---------------------------------------------------------------------------
-- 2. The new building tier: `locations` = a building/site within an org.
-- ---------------------------------------------------------------------------
create table locations (
  id uuid primary key default uuid_generate_v4(),
  organization_id uuid not null references organizations(id) on delete cascade,
  name text not null,
  address text,
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index locations_org_idx on locations(organization_id);

create trigger trg_locations_updated_at before update on locations
  for each row execute function set_updated_at();

alter table locations enable row level security;
create policy "locations_select" on locations for select to authenticated
  using (organization_id = current_organization_id());
create policy "locations_insert" on locations for insert to authenticated
  with check (organization_id = current_organization_id());
create policy "locations_update" on locations for update to authenticated
  using (organization_id = current_organization_id())
  with check (organization_id = current_organization_id());
create policy "locations_delete" on locations for delete to authenticated
  using (organization_id = current_organization_id());

-- ---------------------------------------------------------------------------
-- 3. Rooms gain their building (location_id) + an admin-controlled sort order.
-- A room is restricted from orphaning its building: a building with rooms cannot
-- be dropped (the management flow walks the admin through moving/deleting rooms).
-- ---------------------------------------------------------------------------
alter table rooms add column if not exists location_id uuid references locations(id) on delete restrict;
alter table rooms add column if not exists sort_order integer not null default 0;
create index if not exists rooms_location_idx on rooms(location_id);

-- Backfill: every org that already has rooms gets one "Main building", and all of
-- that org's rooms move into it. New orgs go through the redesigned onboarding.
insert into locations (organization_id, name)
select distinct organization_id, 'Main building'
  from rooms
 where location_id is null
   and not exists (
     select 1 from locations l where l.organization_id = rooms.organization_id
   );

update rooms r
   set location_id = l.id
  from locations l
 where r.location_id is null
   and l.organization_id = r.organization_id;

alter table rooms alter column location_id set not null;

-- =============================================================================
-- 4. RPC layer: re-point every function that referenced the old room table /
-- column at the renamed objects, and add building CRUD.
-- =============================================================================

-- ensure_unassigned_room — get-or-create the org's catch-all room (and a building
-- to hold it). Replaces ensure_unassigned_location. Used as the write-path home
-- when a caller does not supply a room.
create or replace function ensure_unassigned_room(p_org uuid)
returns uuid language plpgsql security definer set search_path = public as $$
declare v_building uuid; v_room uuid;
begin
  select id into v_building
    from locations where organization_id = p_org
    order by sort_order, created_at limit 1;
  if v_building is null then
    insert into locations (organization_id, name)
      values (p_org, 'Main building') returning id into v_building;
  end if;

  select id into v_room
    from rooms where organization_id = p_org and lower(name) = 'unassigned' limit 1;
  if v_room is null then
    insert into rooms (organization_id, location_id, name)
      values (p_org, v_building, 'Unassigned') returning id into v_room;
  end if;
  return v_room;
end $$;
-- Internal-only helper: it takes an arbitrary p_org and has no tenant guard (its
-- callers always pass current_organization_id()), so it must NOT be reachable over
-- REST. Revoke from authenticated too — internal SECURITY DEFINER callers run as
-- the owner and are unaffected. (0079 also enforces this for already-deployed DBs.)
revoke all on function ensure_unassigned_room(uuid) from public, anon, authenticated;

-- create_inventory_item — now room-aware (p_room_id replaces p_location_id).
drop function if exists create_inventory_item(uuid,text,integer,inventory_change_source_t,uuid,uuid);
create or replace function create_inventory_item(
  p_canonical_item_id  uuid,
  p_display_name       text,
  p_initial_quantity   integer,
  p_source             inventory_change_source_t,
  p_zone_id            uuid default null,
  p_room_id            uuid default null
) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_org  uuid := current_organization_id();
  v_item uuid;
  v_room uuid;
begin
  if role_has_capability(auth.uid(), 'inventory.create') is not true then
    raise exception 'forbidden: capability';
  end if;
  if p_canonical_item_id is null then
    raise exception 'forbidden: ambiguous (canonical_item_id required)';
  end if;
  if p_source = 'camera' then
    raise exception 'forbidden: use accept_vision_detection for camera-sourced writes';
  end if;
  if p_initial_quantity < 0 then
    raise exception 'invalid: initial_quantity must be >= 0';
  end if;

  if p_room_id is not null then
    if not exists (select 1 from rooms where id = p_room_id and organization_id = v_org) then
      raise exception 'forbidden: room not found in org';
    end if;
    v_room := p_room_id;
  else
    v_room := ensure_unassigned_room(v_org);
  end if;

  insert into inventory_items
    (organization_id, canonical_item_id, display_name, zone_id, room_id,
     quantity_on_hand, source_breakdown)
    values (v_org, p_canonical_item_id, p_display_name, p_zone_id, v_room, 0, '{}'::jsonb)
    returning id into v_item;

  if p_initial_quantity > 0 then
    perform apply_inventory_change_v2(
      v_item, p_initial_quantity, p_source,
      jsonb_build_object('kind','user_stated','ref_id', null)
    );
  end if;
  return v_item;
end $$;
revoke all on function create_inventory_item(uuid,text,integer,inventory_change_source_t,uuid,uuid)
  from public, anon;
grant execute on function create_inventory_item(uuid,text,integer,inventory_change_source_t,uuid,uuid)
  to authenticated;

-- update_inventory_metadata — p_location_id becomes p_room_id (validated in org).
drop function if exists update_inventory_metadata(uuid,text,text,uuid,integer,text,text,uuid);
create or replace function update_inventory_metadata(
  p_item            uuid,
  p_display_name    text default null,
  p_category        text default null,
  p_zone_id         uuid default null,
  p_reorder_point   integer default null,
  p_unit            text default null,
  p_primary_vendor  text default null,
  p_room_id         uuid default null
) returns void
language plpgsql security definer set search_path = public as $$
declare v_org uuid := current_organization_id();
begin
  if role_has_capability(auth.uid(), 'inventory.adjust') is not true then
    raise exception 'forbidden: capability';
  end if;
  if p_room_id is not null and not exists (
    select 1 from rooms where id = p_room_id and organization_id = v_org
  ) then
    raise exception 'forbidden: room not found in org';
  end if;
  update inventory_items
     set display_name    = coalesce(p_display_name, display_name),
         category        = coalesce(p_category, category),
         zone_id         = coalesce(p_zone_id, zone_id),
         reorder_point   = coalesce(p_reorder_point, reorder_point),
         unit            = coalesce(p_unit, unit),
         primary_vendor  = coalesce(p_primary_vendor, primary_vendor),
         room_id         = coalesce(p_room_id, room_id),
         last_updated_at = now()
   where id = p_item and organization_id = v_org and removed_at is null;
  if not found then
    raise exception 'forbidden: item not found in org or removed';
  end if;
end $$;
revoke all on function update_inventory_metadata(uuid,text,text,uuid,integer,text,text,uuid)
  from public, anon;
grant execute on function update_inventory_metadata(uuid,text,text,uuid,integer,text,text,uuid)
  to authenticated;

-- ---------------------------------------------------------------------------
-- Room management RPCs (rename of the 0073 location_* set; now building-aware).
-- ---------------------------------------------------------------------------
-- create_room — add a room to a building. When p_location_id is omitted, the room
-- lands in the org's default (first) building, get-or-creating "Main building" so
-- the single-building flow needs no building picker.
drop function if exists create_location(text);
create or replace function create_room(p_name text, p_location_id uuid default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_org      uuid := current_organization_id();
  v_name     text := trim(coalesce(p_name, ''));
  v_building uuid;
  v_id       uuid;
begin
  if v_org is null then raise exception 'forbidden: no organization context'; end if;
  if v_name = '' then raise exception 'invalid: room name required'; end if;
  if lower(v_name) = 'unassigned' then
    raise exception 'invalid: "Unassigned" is a reserved room name';
  end if;

  if p_location_id is not null then
    if not exists (select 1 from locations where id = p_location_id and organization_id = v_org) then
      raise exception 'forbidden: location not found in org';
    end if;
    v_building := p_location_id;
  else
    select id into v_building from locations where organization_id = v_org
      order by sort_order, created_at limit 1;
    if v_building is null then
      insert into locations (organization_id, name)
        values (v_org, 'Main building') returning id into v_building;
    end if;
  end if;

  if exists (
    select 1 from rooms where location_id = v_building and lower(name) = lower(v_name)
  ) then
    raise exception 'invalid: a room with that name already exists in this location';
  end if;
  insert into rooms (organization_id, location_id, name)
    values (v_org, v_building, v_name) returning id into v_id;
  return v_id;
end $$;

drop function if exists rename_location(uuid, text);
create or replace function rename_room(p_id uuid, p_name text)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_org  uuid := current_organization_id();
  v_name text := trim(coalesce(p_name, ''));
  v_loc  uuid;
begin
  if v_org is null then raise exception 'forbidden: no organization context'; end if;
  if v_name = '' then raise exception 'invalid: room name required'; end if;
  if lower(v_name) = 'unassigned' then
    raise exception 'invalid: "Unassigned" is a reserved room name';
  end if;
  select location_id into v_loc from rooms where id = p_id and organization_id = v_org;
  if v_loc is null then raise exception 'forbidden: room not found in org'; end if;
  if exists (
    select 1 from rooms where id = p_id and organization_id = v_org and lower(name) = 'unassigned'
  ) then
    raise exception 'forbidden: the Unassigned room cannot be renamed';
  end if;
  if exists (
    select 1 from rooms
     where location_id = v_loc and lower(name) = lower(v_name) and id <> p_id
  ) then
    raise exception 'invalid: a room with that name already exists in this location';
  end if;
  update rooms set name = v_name where id = p_id and organization_id = v_org;
end $$;

drop function if exists delete_location(uuid);
create or replace function delete_room(p_id uuid)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_org        uuid := current_organization_id();
  v_unassigned uuid;
begin
  if v_org is null then raise exception 'forbidden: no organization context'; end if;
  if not exists (select 1 from rooms where id = p_id and organization_id = v_org) then
    raise exception 'forbidden: room not found in org';
  end if;
  if exists (
    select 1 from rooms where id = p_id and organization_id = v_org and lower(name) = 'unassigned'
  ) then
    raise exception 'forbidden: the Unassigned room cannot be deleted';
  end if;
  v_unassigned := ensure_unassigned_room(v_org);
  update inventory_items
     set room_id = v_unassigned, last_updated_at = now()
   where organization_id = v_org and room_id = p_id;
  delete from rooms where id = p_id and organization_id = v_org;
end $$;

drop function if exists set_location_camera(uuid, uuid);
create or replace function set_room_camera(p_id uuid, p_camera_id uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid := current_organization_id();
begin
  if v_org is null then raise exception 'forbidden: no organization context'; end if;
  if not exists (select 1 from rooms where id = p_id and organization_id = v_org) then
    raise exception 'forbidden: room not found in org';
  end if;
  if p_camera_id is not null then
    if not exists (select 1 from cameras where id = p_camera_id and organization_id = v_org) then
      raise exception 'forbidden: camera not found in org';
    end if;
    update rooms set camera_id = null
     where organization_id = v_org and camera_id = p_camera_id and id <> p_id;
  end if;
  update rooms set camera_id = p_camera_id where id = p_id and organization_id = v_org;
end $$;

-- ---------------------------------------------------------------------------
-- Building management RPCs (the new "Location" tier).
-- ---------------------------------------------------------------------------
create or replace function create_building(p_name text, p_address text default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_org  uuid := current_organization_id();
  v_name text := trim(coalesce(p_name, ''));
  v_id   uuid;
begin
  if v_org is null then raise exception 'forbidden: no organization context'; end if;
  if v_name = '' then raise exception 'invalid: location name required'; end if;
  if exists (select 1 from locations where organization_id = v_org and lower(name) = lower(v_name)) then
    raise exception 'invalid: a location with that name already exists';
  end if;
  insert into locations (organization_id, name, address,
    sort_order)
    values (v_org, v_name, nullif(trim(coalesce(p_address,'')), ''),
      coalesce((select max(sort_order) + 1 from locations where organization_id = v_org), 0))
    returning id into v_id;
  return v_id;
end $$;

create or replace function rename_building(p_id uuid, p_name text, p_address text default null)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_org  uuid := current_organization_id();
  v_name text := trim(coalesce(p_name, ''));
begin
  if v_org is null then raise exception 'forbidden: no organization context'; end if;
  if v_name = '' then raise exception 'invalid: location name required'; end if;
  if exists (
    select 1 from locations where organization_id = v_org and lower(name) = lower(v_name) and id <> p_id
  ) then
    raise exception 'invalid: a location with that name already exists';
  end if;
  update locations
     set name = v_name,
         address = coalesce(nullif(trim(coalesce(p_address,'')), ''), address)
   where id = p_id and organization_id = v_org;
  if not found then raise exception 'forbidden: location not found in org'; end if;
end $$;

create or replace function delete_building(p_id uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid := current_organization_id();
begin
  if v_org is null then raise exception 'forbidden: no organization context'; end if;
  if not exists (select 1 from locations where id = p_id and organization_id = v_org) then
    raise exception 'forbidden: location not found in org';
  end if;
  if exists (select 1 from rooms where location_id = p_id and organization_id = v_org) then
    raise exception 'invalid: this location still has rooms — move or delete them first';
  end if;
  delete from locations where id = p_id and organization_id = v_org;
end $$;

revoke all on function create_room(text, uuid) from public, anon;
revoke all on function rename_room(uuid, text) from public, anon;
revoke all on function delete_room(uuid) from public, anon;
revoke all on function set_room_camera(uuid, uuid) from public, anon;
revoke all on function create_building(text, text) from public, anon;
revoke all on function rename_building(uuid, text, text) from public, anon;
revoke all on function delete_building(uuid) from public, anon;
grant execute on function create_room(text, uuid) to authenticated;
grant execute on function rename_room(uuid, text) to authenticated;
grant execute on function delete_room(uuid) to authenticated;
grant execute on function set_room_camera(uuid, uuid) to authenticated;
grant execute on function create_building(text, text) to authenticated;
grant execute on function rename_building(uuid, text, text) to authenticated;
grant execute on function delete_building(uuid) to authenticated;

-- Drop the now-unused catch-all helper from 0072.
drop function if exists ensure_unassigned_location(uuid);

-- =============================================================================
-- 5. create_org_with_locations — onboarding now creates a building + its rooms
-- in one transaction (the p_location_names are ROOM names under a Main building).
-- Signature unchanged so the onboarding route keeps calling it as-is.
-- =============================================================================
create or replace function create_org_with_locations(
  p_name              text,
  p_vertical          vertical_t,
  p_location_names    text[],
  p_vertical_subtype  text default null,
  p_optimization_mode text default 'smart'
) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_uid      uuid := auth.uid();
  v_email    text := lower(coalesce(auth.jwt() ->> 'email', ''));
  v_org_id   uuid;
  v_existing uuid;
  v_building uuid;
  v_mode     text := coalesce(nullif(trim(p_optimization_mode), ''), 'smart');
  v_names    text[];
  v_name     text;
begin
  if v_uid is null then
    raise exception 'forbidden: not authenticated';
  end if;
  if p_name is null or trim(p_name) = '' then
    raise exception 'invalid: organization name required';
  end if;

  select coalesce(array_agg(n order by ord), array[]::text[])
    into v_names
    from (
      select distinct on (lower(trim(n))) trim(n) as n, ord
        from unnest(p_location_names) with ordinality as t(n, ord)
       where n is not null and trim(n) <> ''
       order by lower(trim(n)), ord
    ) deduped;

  if v_names is null or array_length(v_names, 1) is null then
    raise exception 'invalid: at least one room is required';
  end if;

  select organization_id into v_existing
    from users where id = v_uid and removed_at is null;

  if v_existing is not null then
    v_org_id := v_existing;
  else
    insert into organizations (
      name, vertical, vertical_subtype, onboarding_status, vendor_universe_status
    ) values (
      trim(p_name), p_vertical, p_vertical_subtype, 'org_created', 'pending'
    ) returning id into v_org_id;

    insert into users (id, organization_id, email, role)
    values (v_uid, v_org_id, v_email, 'owner')
    on conflict (id) do update
      set organization_id = excluded.organization_id, role = 'owner';

    update organizations
       set created_by = v_uid,
           slug = regexp_replace(lower(trim(p_name)), '[^a-z0-9]+', '-', 'g')
                  || '-' || substr(v_org_id::text, 1, 8)
     where id = v_org_id;

    insert into org_settings (organization_id, key, value) values
      (v_org_id, 'vision.confidence_high_threshold', '0.85'::jsonb),
      (v_org_id, 'vision.confidence_medium_threshold', '0.6'::jsonb),
      (v_org_id, 'recommendation.stale_window', '"14 days"'::jsonb),
      (v_org_id, 'recommendation.dismiss_resurface', '"30 days"'::jsonb),
      (v_org_id, 'optimization.default_mode', to_jsonb(v_mode))
    on conflict (organization_id, key) do nothing;
  end if;

  -- One building holds the onboarding rooms. Reuse the org's first building if it
  -- already has one (re-confirmation / invited user), else create "Main building".
  select id into v_building
    from locations where organization_id = v_org_id
    order by sort_order, created_at limit 1;
  if v_building is null then
    insert into locations (organization_id, name)
      values (v_org_id, 'Main building') returning id into v_building;
  end if;

  foreach v_name in array v_names loop
    if not exists (
      select 1 from rooms
       where location_id = v_building and lower(name) = lower(v_name)
    ) then
      insert into rooms (organization_id, location_id, name)
        values (v_org_id, v_building, v_name);
    end if;
  end loop;

  update organizations
     set onboarding_status = 'complete',
         onboarded_at = coalesce(onboarded_at, now())
   where id = v_org_id;

  return v_org_id;
end $$;

revoke all on function create_org_with_locations(text, vertical_t, text[], text, text)
  from public, anon;
grant execute on function create_org_with_locations(text, vertical_t, text[], text, text)
  to authenticated;

-- =============================================================================
-- 6. Re-point the fuzzy search RPCs (0075) at the renamed room objects. The
-- public shape is unchanged; "location"/"locationName" now name the ROOM (Mate's
-- grounding rework renames these in a later stage).
-- =============================================================================
create or replace function search_inventory_fuzzy(
  p_org   uuid,
  p_query text,
  p_limit int default 20
) returns table (
  id uuid, display_name text, category text, quantity_on_hand integer,
  reorder_point integer, unit text, location text, zone text, score real
)
language plpgsql stable security invoker set search_path = public as $$
begin
  if p_query is null or btrim(p_query) = '' then
    raise exception 'invalid: query must not be null or blank';
  end if;
  return query
    select i.id, i.display_name, i.category, i.quantity_on_hand,
           i.reorder_point, i.unit,
           r.name  as location,
           z.label as zone,
           similarity(lower(i.display_name), lower(p_query)) as score
      from inventory_items i
      left join rooms r on r.id = i.room_id
      left join zones z on z.id = i.zone_id
     where i.organization_id = p_org
       and i.removed_at is null
       and (lower(i.display_name) like '%' || lower(p_query) || '%'
            or similarity(lower(i.display_name), lower(p_query)) >= 0.25)
     order by similarity(lower(i.display_name), lower(p_query)) desc,
              i.quantity_on_hand desc
     limit greatest(coalesce(p_limit, 20), 1);
end $$;
revoke all on function search_inventory_fuzzy(uuid, text, int) from public, anon;
grant execute on function search_inventory_fuzzy(uuid, text, int) to authenticated;

create or replace function items_in_location(
  p_org      uuid,
  p_location text,
  p_limit    int default 50
) returns jsonb
language plpgsql stable security invoker set search_path = public as $$
declare
  v_loc_id    uuid;
  v_loc_name  text;
  v_items     jsonb;
  v_available jsonb;
begin
  if p_location is null or btrim(p_location) = '' then
    raise exception 'invalid: location must not be null or blank';
  end if;

  select r.id, r.name into v_loc_id, v_loc_name
    from rooms r
   where r.organization_id = p_org
     and (lower(r.name) like '%' || lower(p_location) || '%'
          or similarity(lower(r.name), lower(p_location)) >= 0.2)
   order by similarity(lower(r.name), lower(p_location)) desc
   limit 1;

  if v_loc_id is null then
    select coalesce(jsonb_agg(r.name order by r.name), '[]'::jsonb)
      into v_available
      from rooms r
     where r.organization_id = p_org;
    return jsonb_build_object(
      'matched', false, 'locationName', null,
      'items', '[]'::jsonb, 'available', v_available
    );
  end if;

  select coalesce(
           jsonb_agg(
             jsonb_build_object(
               'id', x.id, 'display_name', x.display_name,
               'quantity_on_hand', x.quantity_on_hand, 'unit', x.unit, 'category', x.category
             ) order by x.display_name
           ), '[]'::jsonb
         )
    into v_items
    from (
      select i.id, i.display_name, i.quantity_on_hand, i.unit, i.category
        from inventory_items i
       where i.organization_id = p_org and i.room_id = v_loc_id and i.removed_at is null
       order by i.display_name
       limit greatest(coalesce(p_limit, 50), 1)
    ) x;

  return jsonb_build_object(
    'matched', true, 'locationName', v_loc_name,
    'items', v_items, 'available', '[]'::jsonb
  );
end $$;
revoke all on function items_in_location(uuid, text, int) from public, anon;
grant execute on function items_in_location(uuid, text, int) to authenticated;
