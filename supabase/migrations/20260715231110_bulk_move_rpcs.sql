-- 20260715120000_bulk_move_rpcs.sql
-- PM-332: make a bulk stock move all-or-nothing.
--
-- Today both bulk-move callers loop a per-item move from the app and tally
-- moved/skipped/failed, so a failure partway (a bad quantity, a dropped
-- connection, or someone else moving that stock first) strands half an order —
-- the worst failure on the one flow inventory accuracy depends on. These two
-- RPCs replace the loops with a single transactional call each: the whole order
-- lands or nothing does, and the mover just retries.
--
-- Pattern mirrors the existing bulk_* RPCs (0106): a server-side loop that
-- DELEGATES to the per-row move function (so every capability, org, room, and
-- on-hand guard stays IDENTICAL), wrapped in one block whose EXCEPTION handler
-- rolls the WHOLE batch back and returns { ok:false, rolledBack:true, error }.
-- A `forbidden:*` error is re-raised so an unauthorized call still surfaces.

-- 1. Logged-in bulk move. Relocates every item in p_item_ids to one room, in one
--    transaction. Delegates each line the same way the route did per-item:
--      * already in the destination        -> skipped
--      * has stock (+canonical)            -> apply_transfer (real Transfer + ledger)
--      * empty / uncanonicalized record    -> update_inventory_metadata (relocate only)
--    An unknown / removed / foreign row (e.g. someone else moved it first) aborts
--    the batch, so the counts are never left half-moved.
create or replace function bulk_move_to_room(p_to_room_id uuid, p_item_ids uuid[])
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_org     uuid := current_organization_id();
  v_id      uuid;
  v_room    uuid;
  v_qty     integer;
  v_canon   uuid;
  v_moved   int := 0;
  v_skipped int := 0;
begin
  if role_has_capability(auth.uid(), 'inventory.adjust') is not true then
    raise exception 'forbidden: capability';
  end if;

  if not exists (
    select 1 from rooms where id = p_to_room_id and organization_id = v_org
  ) then
    raise exception 'not found: destination room';
  end if;

  foreach v_id in array coalesce(p_item_ids, '{}'::uuid[])
  loop
    select room_id, quantity_on_hand, canonical_item_id
      into v_room, v_qty, v_canon
      from inventory_items
     where id = v_id and organization_id = v_org and removed_at is null;
    if not found then
      -- Unknown / already-removed / foreign row: abort so the whole order rolls
      -- back and the mover retries against the fresh state.
      raise exception 'not found: item %', v_id;
    end if;

    if v_room = p_to_room_id then
      v_skipped := v_skipped + 1;                       -- already in the destination
      continue;
    end if;

    if coalesce(v_qty, 0) > 0 and v_canon is not null then
      perform apply_transfer(v_id, p_to_room_id, v_qty,
                             'manual'::transfer_source_t, null, null);
    else
      perform update_inventory_metadata(v_id, null, null, null, null, null, null, null,
                                        p_to_room_id);   -- empty record: relocate only
    end if;
    v_moved := v_moved + 1;
  end loop;

  return jsonb_build_object('ok', true, 'moved', v_moved, 'skipped', v_skipped);
exception
  when others then
    if sqlerrm like 'forbidden:%' then raise; end if;
    return jsonb_build_object('ok', false, 'rolledBack', true, 'error', sqlerrm);
end $$;

revoke all on function bulk_move_to_room(uuid, uuid[]) from public, anon;
grant execute on function bulk_move_to_room(uuid, uuid[]) to authenticated;

-- 2. Guest (room-QR) bulk move. Service-role-only sibling for the hub run: ship a
--    whole order to one facility in one transaction. Delegates each line to
--    room_qr_move_item, so the source-must-live-in-the-scanned-room guard and the
--    guest ledger (transfer + notes naming the submitter) stay identical. The
--    caller passes org/room/submitter from the signed grant, never the client.
create or replace function room_qr_bulk_move_items(
  p_org          uuid,
  p_from_room_id uuid,
  p_to_room_id   uuid,
  p_lines        jsonb,
  p_submitter    text
) returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_line  jsonb;
  v_moved int := 0;
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'forbidden: service role only';
  end if;
  if jsonb_typeof(p_lines) is distinct from 'array' then
    raise exception 'invalid: lines must be a json array';
  end if;

  for v_line in select * from jsonb_array_elements(p_lines)
  loop
    perform room_qr_move_item(
      p_org,
      p_from_room_id,
      p_to_room_id,
      (v_line->>'from_item')::uuid,
      (v_line->>'qty')::integer,
      p_submitter
    );
    v_moved := v_moved + 1;
  end loop;

  return jsonb_build_object('ok', true, 'moved', v_moved);
exception
  when others then
    if sqlerrm like 'forbidden:%' then raise; end if;
    return jsonb_build_object('ok', false, 'rolledBack', true, 'error', sqlerrm);
end $$;

-- Service-role bypasses grants; lock everyone else out explicitly.
revoke all on function room_qr_bulk_move_items(uuid, uuid, uuid, jsonb, text)
  from public, anon, authenticated;
