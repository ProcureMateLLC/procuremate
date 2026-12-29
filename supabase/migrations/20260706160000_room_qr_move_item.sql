-- 20260706160000_room_qr_move_item.sql
-- PM-274: let a room-QR guest MOVE inventory out of the room they scanned into
-- another room in the same org.
--
-- Service-role-only sibling of apply_transfer (0107). A guest has no session, so
-- org and rooms are passed explicitly and the whole thing runs only for the
-- service role — mirroring room_qr_add_item (0105). The critical guard is that
-- the source item must physically live in the SCANNED room (p_from_room_id, taken
-- server-side from the signed guest grant, never the client), so a guest can only
-- move stock out of their own room. Everything else replays the exact
-- apply_transfer ledger: a transfers row + two internal_transfer balance rows
-- linked to it + the PM-192 empty-origin soft-remove. The guest has no user row to
-- record as the actor, so their name rides in the transfer + change notes, which
-- is what the item Timeline renders for "who moved it".

create or replace function room_qr_move_item(
  p_org          uuid,
  p_from_room_id uuid,
  p_to_room_id   uuid,
  p_from_item    uuid,
  p_qty          integer,
  p_submitter    text
) returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_can       uuid;
  v_name      text;
  v_qty       integer;
  v_from_room uuid;
  v_to_item   uuid;
  v_transfer  uuid;
  v_note      text;
  v_c1        uuid;
  v_c2        uuid;
  v_submitter text := nullif(btrim(coalesce(p_submitter, '')), '');
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'forbidden: service role only';
  end if;
  if p_qty is null or p_qty <= 0 then
    raise exception 'invalid: quantity must be positive';
  end if;
  if p_from_room_id = p_to_room_id then
    raise exception 'invalid: item is already in that room';
  end if;

  -- Source item must be in THIS org and physically live in the scanned room. The
  -- room check is the guard that binds the guest to moving only their own stock.
  select canonical_item_id, display_name, quantity_on_hand, room_id
    into v_can, v_name, v_qty, v_from_room
    from inventory_items
   where id = p_from_item and organization_id = p_org and removed_at is null;
  if not found then
    raise exception 'forbidden: source item not found in org';
  end if;
  if v_from_room is distinct from p_from_room_id then
    raise exception 'forbidden: item is not in the scanned room';
  end if;
  if v_can is null then
    raise exception 'invalid: this item cannot be moved between rooms';
  end if;
  if p_qty > coalesce(v_qty, 0) then
    raise exception 'invalid: only % on hand to move', coalesce(v_qty, 0);
  end if;

  -- Destination must be a real room in this org (cross-building allowed, as with
  -- apply_transfer since 0100).
  if not exists (
    select 1 from rooms where id = p_to_room_id and organization_id = p_org
  ) then
    raise exception 'forbidden: destination room not found in org';
  end if;

  -- Find-or-create the destination room's record for this product.
  select id into v_to_item
    from inventory_items
   where organization_id = p_org and canonical_item_id = v_can
     and room_id = p_to_room_id and removed_at is null
   limit 1;
  if v_to_item is null then
    insert into inventory_items
      (organization_id, canonical_item_id, display_name, room_id, quantity_on_hand, source_breakdown)
      values (p_org, v_can, v_name, p_to_room_id, 0, '{}'::jsonb)
      returning id into v_to_item;
  end if;

  v_note := case
              when v_submitter is not null then 'Moved by ' || v_submitter || ' (room QR)'
              else 'Moved via room QR'
            end;

  insert into transfers
    (organization_id, canonical_item_id, display_name, quantity,
     from_room_id, to_room_id, from_item_id, to_item_id, source, confidence, notes, created_by)
    values (p_org, v_can, v_name, p_qty,
     p_from_room_id, p_to_room_id, p_from_item, v_to_item, 'manual', null, v_note, null)
    returning id into v_transfer;

  -- Two balance rows via the org-explicit base writer. The session-scoped
  -- apply_inventory_change_v2 that apply_transfer uses derives org from the
  -- session and is unusable for a guest, so we call the base writer with p_org.
  -- The submitter rides in p_notes so the Timeline note names who moved it.
  v_c1 := apply_inventory_change(
            p_org, p_from_item, -p_qty, 'internal_transfer'::inventory_change_source_t,
            null, v_note, null);
  v_c2 := apply_inventory_change(
            p_org, v_to_item, p_qty, 'internal_transfer'::inventory_change_source_t,
            null, v_note, null);

  update inventory_changes set transfer_id = v_transfer where id in (v_c1, v_c2);

  -- PM-192 parity: if the move emptied the source room, soft-remove the row so it
  -- doesn't linger as a qty-0 ghost. Guests have no user id, so removed_by is null.
  if coalesce(v_qty, 0) - p_qty = 0 then
    update inventory_items
       set removed_at = now(),
           removed_reason = 'emptied by transfer',
           last_updated_at = now()
     where id = p_from_item
       and organization_id = p_org
       and removed_at is null
       and quantity_on_hand = 0;
  end if;

  return jsonb_build_object(
    'transfer_id', v_transfer,
    'to_item_id',  v_to_item,
    'moved',       p_qty
  );
end $$;

-- Service-role bypasses grants; lock everyone else out explicitly (as room_qr_add_item).
revoke all on function room_qr_move_item(uuid, uuid, uuid, uuid, integer, text)
  from public, anon, authenticated;
