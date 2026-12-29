-- 0099_inventory_merge_on_add.sql
-- PM-167 (Layer 1): merge-on-add for inventory.
--
-- Until now create_inventory_item always INSERTed a new inventory_items row, so
-- adding the same product twice produced duplicate stock rows with separate
-- counts. This redefinition makes the add path reuse the existing active stock
-- row for the same (organization, canonical_item_id, room) and apply the new
-- quantity to it instead — the "option 1": one stock row per item per room.
-- The quantity is still applied through apply_inventory_change_v2 so the audit
-- trail and source_breakdown stay correct.
--
-- Scope: this only prevents NEW duplicates. Collapsing duplicate rows that
-- already exist and adding a hard unique constraint is a separate, higher-risk
-- backfill (PM-173) — the lookup-then-insert here is not yet race-proof on its
-- own, which that constraint will close.
--
-- The signature is unchanged, so generated DB types are unaffected.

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

  -- Merge-on-add (PM-167): reuse the existing active stock row for this
  -- (org, canonical, room) rather than creating a duplicate. v_room is always
  -- resolved (Unassigned when none was given), so this is an exact match — no
  -- null handling needed. zone_id is deliberately NOT part of the key: a zone is
  -- a finer subdivision within a room, and "the same item in this room" is the
  -- identity the user means when re-adding stock.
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

revoke all on function create_inventory_item(uuid,text,integer,inventory_change_source_t,uuid,uuid)
  from public, anon;
grant execute on function create_inventory_item(uuid,text,integer,inventory_change_source_t,uuid,uuid)
  to authenticated;
