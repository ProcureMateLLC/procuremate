-- 20260722120100_transfer_row_locks
--
-- Concurrency hardening for internal transfers (root-cause #2). apply_transfer
-- (0107) and its guest sibling room_qr_move_item (20260706160000) read the source
-- row's quantity_on_hand with a NON-locking SELECT, checked "enough on hand", then
-- decremented. Two concurrent moves from the same source both read the same
-- on-hand, both pass the check, and both decrement — the per-row `+= delta` is
-- atomic so the arithmetic isn't lost, but nothing floors it, so the source can be
-- driven NEGATIVE (oversell), which then poisons reorder verdicts and burn-rate.
--
-- Two fixes, matching the proven pattern in room_qr_consume (20260719120000):
--   1. Lock the source row (SELECT … FOR UPDATE) before the "enough on hand"
--      check, so concurrent moves serialize and the second sees the first's
--      committed decrement — its check then correctly fails if stock ran out.
--   2. Make the destination find-or-create race-safe. The partial unique index
--      inventory_items_org_canonical_room_uidx makes a concurrent duplicate insert
--      raise 23505, which aborted the whole transfer ("fails, then works on
--      retry"). INSERT … ON CONFLICT DO NOTHING + re-select uses the row the other
--      txn created instead of erroring.
--
-- Bodies are otherwise the current definitions (apply_transfer 0107,
-- room_qr_move_item 20260706160000). Signatures unchanged — no type regen.

-- ---------------------------------------------------------------------------
-- apply_transfer (session/staff path)
-- ---------------------------------------------------------------------------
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

  -- Lock the source row so concurrent moves from the same item serialize: the
  -- second blocks here, then reads the first's committed decrement below and its
  -- "enough on hand" check fails instead of overselling into the negative.
  select canonical_item_id, display_name, quantity_on_hand, room_id
    into v_can, v_name, v_qty, v_from_room
    from inventory_items
   where id = p_from_item and organization_id = v_org and removed_at is null
   for update;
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

  -- Find-or-create the destination room's record for this product. ON CONFLICT
  -- DO NOTHING + re-select so a concurrent transfer creating the same dest row
  -- (23505 on inventory_items_org_canonical_room_uidx) is handled cleanly.
  select id into v_to_item
    from inventory_items
   where organization_id = v_org and canonical_item_id = v_can
     and room_id = p_to_room_id and removed_at is null
   limit 1;
  if v_to_item is null then
    insert into inventory_items
      (organization_id, canonical_item_id, display_name, room_id, quantity_on_hand, source_breakdown)
      values (v_org, v_can, v_name, p_to_room_id, 0, '{}'::jsonb)
      on conflict (organization_id, canonical_item_id, room_id)
        where canonical_item_id is not null and removed_at is null
      do nothing
      returning id into v_to_item;
    if v_to_item is not null then
      v_created := true;
    else
      -- Lost the create race to a concurrent transfer; use the existing row.
      select id into v_to_item
        from inventory_items
       where organization_id = v_org and canonical_item_id = v_can
         and room_id = p_to_room_id and removed_at is null
       limit 1;
    end if;
  end if;
  if v_to_item is null then
    -- Extremely narrow: the row we conflicted with was concurrently soft-removed
    -- between the ON CONFLICT and the re-select. Fail cleanly and retryably rather
    -- than propagating a NULL to_item_id into the ledger.
    raise exception 'conflict: destination unavailable, please retry';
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

  -- PM-192: if the source room is now empty, soft-remove the row instead of
  -- leaving a qty-0 ghost that keeps counting toward totals / below-par severity.
  -- Reversible (removed_at only), idempotent (only the genuinely-empty, still-live
  -- row matches), authorized by the inventory.adjust check above.
  if coalesce(v_qty, 0) - p_quantity = 0 then
    update inventory_items
       set removed_at = now(),
           removed_by = auth.uid(),
           removed_reason = 'emptied by transfer',
           last_updated_at = now()
     where id = p_from_item
       and organization_id = v_org
       and removed_at is null
       and quantity_on_hand = 0;
  end if;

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

-- ---------------------------------------------------------------------------
-- room_qr_move_item (guest path) — same source lock + race-safe dest.
-- ---------------------------------------------------------------------------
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
  -- FOR UPDATE serializes concurrent guest moves so on-hand can't go negative.
  select canonical_item_id, display_name, quantity_on_hand, room_id
    into v_can, v_name, v_qty, v_from_room
    from inventory_items
   where id = p_from_item and organization_id = p_org and removed_at is null
   for update;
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

  -- Find-or-create the destination room's record for this product (race-safe).
  select id into v_to_item
    from inventory_items
   where organization_id = p_org and canonical_item_id = v_can
     and room_id = p_to_room_id and removed_at is null
   limit 1;
  if v_to_item is null then
    insert into inventory_items
      (organization_id, canonical_item_id, display_name, room_id, quantity_on_hand, source_breakdown)
      values (p_org, v_can, v_name, p_to_room_id, 0, '{}'::jsonb)
      on conflict (organization_id, canonical_item_id, room_id)
        where canonical_item_id is not null and removed_at is null
      do nothing
      returning id into v_to_item;
    if v_to_item is null then
      select id into v_to_item
        from inventory_items
       where organization_id = p_org and canonical_item_id = v_can
         and room_id = p_to_room_id and removed_at is null
       limit 1;
    end if;
  end if;
  if v_to_item is null then
    -- Narrow race: the conflicting row was concurrently soft-removed between the
    -- ON CONFLICT and the re-select. Fail cleanly rather than passing a NULL dest.
    raise exception 'conflict: destination unavailable, please retry';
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

notify pgrst, 'reload schema';
