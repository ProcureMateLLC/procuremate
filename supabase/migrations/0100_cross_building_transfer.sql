-- =============================================================================
-- Cross-building transfers — relax apply_transfer's same-building constraint.
--
--
-- The Buy board now surfaces surplus in OTHER buildings as transfer sources before
-- recommending a purchase, and lets the user move from one in a single click. The
-- original move RPC (0078) hard-required the destination room to share a
-- location_id with the source (intra-location rebalance only). We drop that clause
-- so a move can cross buildings within the same org; every other guard — capability
-- check, quantity validation, find-or-create destination, the two linked
-- inventory_changes, the transfers row — is unchanged. No table or enum change.
-- =============================================================================

create or replace function apply_transfer(
  p_from_item   uuid,
  p_to_room_id  uuid,
  p_quantity    integer,
  p_source      transfer_source_t default 'manual',
  p_confidence  numeric default null,
  p_notes       text default null
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_org         uuid := current_organization_id();
  v_can         uuid;
  v_name        text;
  v_qty         integer;
  v_from_room   uuid;
  v_to_item     uuid;
  v_created     boolean := false;
  v_transfer    uuid;
  v_c1          uuid;
  v_c2          uuid;
begin
  if role_has_capability(auth.uid(), 'inventory.adjust') is not true then
    raise exception 'forbidden: capability';
  end if;
  if p_quantity is null or p_quantity <= 0 then
    raise exception 'invalid: quantity must be > 0';
  end if;

  select canonical_item_id, display_name, quantity_on_hand, room_id
    into v_can, v_name, v_qty, v_from_room
    from inventory_items
   where id = p_from_item and organization_id = v_org and removed_at is null;
  if not found then
    raise exception 'forbidden: source item not found in org';
  end if;
  if v_can is null then
    raise exception 'invalid: this item cannot be moved between rooms';
  end if;
  if v_from_room = p_to_room_id then
    raise exception 'invalid: item is already in that room';
  end if;
  if p_quantity > coalesce(v_qty, 0) then
    raise exception 'invalid: only % on hand to move', coalesce(v_qty, 0);
  end if;

  -- Destination must be a real room in this org. Cross-building moves are allowed:
  -- the source and destination rooms need NOT share a location_id (relaxed from 0078).
  if not exists (
    select 1
      from rooms dr
     where dr.id = p_to_room_id
       and dr.organization_id = v_org
  ) then
    raise exception 'forbidden: destination room not found in org';
  end if;

  -- Find-or-create the destination room's record for this product.
  select id into v_to_item
    from inventory_items
   where organization_id = v_org and canonical_item_id = v_can
     and room_id = p_to_room_id and removed_at is null
   limit 1;
  if v_to_item is null then
    insert into inventory_items
      (organization_id, canonical_item_id, display_name, room_id, quantity_on_hand, source_breakdown)
      values (v_org, v_can, v_name, p_to_room_id, 0, '{}'::jsonb)
      returning id into v_to_item;
    v_created := true;
  end if;

  insert into transfers
    (organization_id, canonical_item_id, display_name, quantity,
     from_room_id, to_room_id, from_item_id, to_item_id, source, confidence, notes, created_by)
    values (v_org, v_can, v_name, p_quantity,
     v_from_room, p_to_room_id, p_from_item, v_to_item, p_source, p_confidence, p_notes, auth.uid())
    returning id into v_transfer;

  -- The two balance rows. internal_transfer + user_stated proof is an allowed combo.
  v_c1 := apply_inventory_change_v2(p_from_item, -p_quantity, 'internal_transfer',
            jsonb_build_object('kind','user_stated','ref_id', null));
  v_c2 := apply_inventory_change_v2(v_to_item, p_quantity, 'internal_transfer',
            jsonb_build_object('kind','user_stated','ref_id', null));

  update inventory_changes set transfer_id = v_transfer where id in (v_c1, v_c2);

  return jsonb_build_object(
    'transfer_id', v_transfer,
    'to_item_id',  v_to_item,
    'moved',       p_quantity,
    'created_dest', v_created
  );
end $$;

revoke all on function apply_transfer(uuid, uuid, integer, transfer_source_t, numeric, text)
  from public, anon;
grant execute on function apply_transfer(uuid, uuid, integer, transfer_source_t, numeric, text)
  to authenticated;
