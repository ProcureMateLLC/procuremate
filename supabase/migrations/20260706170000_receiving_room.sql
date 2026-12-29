-- 20260706170000_receiving_room.sql
-- PM-275: a reserved "Receiving" room for invoice check-in intake.
--
-- Deliveries approved from an invoice used to land in "Unassigned" (the generic
-- catch-all), blurring "just arrived, needs placing" with random unplaced stock.
-- This adds a second reserved room, "Receiving", that new invoice-delivered items
-- deposit into by default; placement then happens through the normal Locations
-- board / transfer machinery. Mirrors the Unassigned room pattern (auto-created,
-- undeletable, unrenameable) so the two behave identically as system rooms.
--
-- Only NEW products from a vendor delivery route to Receiving. Existing items keep
-- adding to the room they already live in, and manual/other creates still fall back
-- to Unassigned — so this is a narrow, low-surprise change to the intake default.

-- Get-or-create the org's reserved Receiving room. Internal-only (mirrors
-- ensure_unassigned_room): callers always pass current_organization_id(), so it
-- must not be REST-reachable.
create or replace function ensure_receiving_room(p_org uuid)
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
    from rooms where organization_id = p_org and lower(name) = 'receiving' limit 1;
  if v_room is null then
    insert into rooms (organization_id, location_id, name)
      values (p_org, v_building, 'Receiving') returning id into v_room;
  end if;
  return v_room;
end $$;
revoke all on function ensure_receiving_room(uuid) from public, anon, authenticated;

-- create_inventory_item — route a roomless vendor_delivery create into Receiving
-- instead of Unassigned. Otherwise byte-identical to the 0099 merge-on-add body.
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
  elsif p_source = 'vendor_delivery' then
    -- Invoice check-in intake: park new deliveries in Receiving for placement.
    v_room := ensure_receiving_room(v_org);
  else
    v_room := ensure_unassigned_room(v_org);
  end if;

  select id into v_item
    from inventory_items
   where organization_id = v_org
     and canonical_item_id = p_canonical_item_id
     and room_id = v_room
     and removed_at is null
   order by created_at
   limit 1;

  if v_item is null then
    insert into inventory_items
      (organization_id, canonical_item_id, display_name, zone_id, room_id,
       quantity_on_hand, source_breakdown)
      values (v_org, p_canonical_item_id, p_display_name, p_zone_id, v_room, 0, '{}'::jsonb)
      returning id into v_item;
  end if;

  if p_initial_quantity > 0 then
    perform apply_inventory_change_v2(
      v_item, p_initial_quantity, p_source,
      jsonb_build_object('kind','user_stated','ref_id', null)
    );
  end if;
  return v_item;
end $$;

-- delete_room — Receiving joins Unassigned as an undeletable reserved room.
-- (Body otherwise identical to prod: relocates items to Unassigned, then drops.)
create or replace function delete_room(p_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_org        uuid := current_organization_id();
  v_unassigned uuid;
  v_room_name  text;
  v_note       text;
  v_reassigned int := 0;
  v_merged     int := 0;
  rec          record;
  v_dest       uuid;
  v_transfer   uuid;
  v_c1         uuid;
  v_c2         uuid;
begin
  if v_org is null then raise exception 'forbidden: no organization context'; end if;
  select name into v_room_name from rooms where id = p_id and organization_id = v_org;
  if v_room_name is null then
    raise exception 'forbidden: room not found in org';
  end if;
  if lower(v_room_name) = 'unassigned' then
    raise exception 'forbidden: the Unassigned room cannot be deleted';
  end if;
  if lower(v_room_name) = 'receiving' then
    raise exception 'forbidden: the Receiving room cannot be deleted';
  end if;

  v_unassigned := ensure_unassigned_room(v_org);
  v_note := 'Room "' || v_room_name || '" deleted';

  for rec in
    select id, canonical_item_id, display_name, quantity_on_hand
      from inventory_items
     where organization_id = v_org and room_id = p_id and removed_at is null
  loop
    v_reassigned := v_reassigned + 1;

    v_dest := null;
    if rec.canonical_item_id is not null and coalesce(rec.quantity_on_hand, 0) > 0 then
      select id into v_dest
        from inventory_items
       where organization_id = v_org
         and canonical_item_id = rec.canonical_item_id
         and room_id = v_unassigned
         and removed_at is null
         and id <> rec.id
       limit 1;
    end if;

    if v_dest is not null then
      insert into transfers
        (organization_id, canonical_item_id, display_name, quantity,
         from_room_id, to_room_id, from_item_id, to_item_id, source, notes, created_by)
        values (v_org, rec.canonical_item_id, rec.display_name, rec.quantity_on_hand,
         p_id, v_unassigned, rec.id, v_dest, 'manual', v_note, auth.uid())
        returning id into v_transfer;

      v_c1 := apply_inventory_change_v2(rec.id, -rec.quantity_on_hand, 'internal_transfer',
                jsonb_build_object('kind', 'user_stated', 'ref_id', null));
      v_c2 := apply_inventory_change_v2(v_dest, rec.quantity_on_hand, 'internal_transfer',
                jsonb_build_object('kind', 'user_stated', 'ref_id', null));
      update inventory_changes set transfer_id = v_transfer where id in (v_c1, v_c2);

      update inventory_items
         set removed_at = now(), room_id = v_unassigned, last_updated_at = now()
       where id = rec.id;
      v_merged := v_merged + 1;
    else
      update inventory_items
         set room_id = v_unassigned, last_updated_at = now()
       where id = rec.id;
    end if;
  end loop;

  delete from rooms where id = p_id and organization_id = v_org;

  return jsonb_build_object('reassigned', v_reassigned, 'merged', v_merged, 'to_room', v_unassigned);
end $$;

-- rename_room — Receiving joins Unassigned as reserved (can't be renamed, and no
-- room can be renamed TO a reserved name). Body otherwise identical to prod.
create or replace function rename_room(p_id uuid, p_name text)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_org  uuid := current_organization_id();
  v_name text := trim(coalesce(p_name, ''));
  v_loc  uuid;
begin
  if v_org is null then raise exception 'forbidden: no organization context'; end if;
  if v_name = '' then raise exception 'invalid: room name required'; end if;
  if lower(v_name) in ('unassigned', 'receiving') then
    raise exception 'invalid: "%" is a reserved room name', initcap(v_name);
  end if;
  select location_id into v_loc from rooms where id = p_id and organization_id = v_org;
  if v_loc is null then raise exception 'forbidden: room not found in org'; end if;
  if exists (
    select 1 from rooms
     where id = p_id and organization_id = v_org and lower(name) in ('unassigned', 'receiving')
  ) then
    raise exception 'forbidden: a reserved room cannot be renamed';
  end if;
  if exists (
    select 1 from rooms
     where location_id = v_loc and lower(name) = lower(v_name) and id <> p_id
  ) then
    raise exception 'invalid: a room with that name already exists in this location';
  end if;
  update rooms set name = v_name where id = p_id and organization_id = v_org;
end $$;
