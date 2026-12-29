-- 20260719120000_room_qr_consume.sql
-- PM-360: atomic, floored guest "take stock out" (consume) for room QR.
--
-- Before this, the consume ROUTE read on-hand, clamped the ask in app code, then wrote
-- a negative delta through apply_inventory_change in a SEPARATE statement. The read and
-- the write were two round-trips, and apply_inventory_change never floors at zero, so
-- two concurrent takes (or a take racing a camera detection / count) could both read the
-- same on-hand and both deduct the full amount — driving quantity_on_hand negative, with
-- no warning and no review, feeding a wrong number straight into the reorder verdicts and
-- burn-rate math.
--
-- This is the dedicated service-role RPC that the route comment tracked for "the DB
-- owner". It locks the item row (FOR UPDATE) so concurrent takes serialize — each sees
-- the other's committed decrement instead of both reading the same on-hand — floors the
-- deduction at zero, writes the SAME ledger row apply_inventory_change already does (so
-- the item Timeline is unchanged), and RETURNS the amount actually applied so the route
-- can tell the guest the truth ("Only N were left").
--
-- apply_inventory_change is deliberately left untouched: it is the shared low-level writer
-- for camera ingest and transfers, which raise-on-over-ask rather than floor. Flooring it
-- there would silently mask negative-delta bugs on those paths. Consume gets its own
-- floored, self-reporting seam — the same posture as room_qr_add_item / room_qr_move_item
-- being service-role-only guest siblings.
--
-- Guards mirror room_qr_move_item (0105 / 20260706160000): service role only, and the
-- item must be in THIS org and physically in the SCANNED room (p_room_id comes from the
-- signed guest grant, never the client) with the room's QR still enabled. Unlike
-- move_item, which raises for those "can't take here" cases (its route treats every raise
-- as a line failure), consume returns a structured outcome so the route can map it to a
-- clean 404 without string-matching a DB message.

create or replace function room_qr_consume(
  p_org       uuid,
  p_room_id   uuid,
  p_item      uuid,
  p_qty       integer,
  p_submitter text
) returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_qty        integer;
  v_room       uuid;
  v_qr_enabled boolean;
  v_applied    integer;
  v_submitter  text := nullif(btrim(coalesce(p_submitter, '')), '');
  v_notes      text;
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'forbidden: service role only';
  end if;
  if p_qty is null or p_qty <= 0 then
    raise exception 'invalid: quantity must be positive';
  end if;

  -- Lock the item row so concurrent takes serialize. Lock only inventory_items
  -- (FOR UPDATE OF i) — we read rooms.qr_enabled but never need to lock the room.
  select i.quantity_on_hand, i.room_id, r.qr_enabled
    into v_qty, v_room, v_qr_enabled
    from inventory_items i
    join rooms r on r.id = i.room_id
   where i.id = p_item and i.organization_id = p_org and i.removed_at is null
   for update of i;

  -- Not in this org, or already soft-removed → nothing takeable here.
  if not found then
    return jsonb_build_object('outcome', 'not_takeable');
  end if;
  -- Bind the guest to the scanned room (the guard that stops a guest drawing down
  -- another room's stock), and honor a QR turned off after they scanned.
  if v_room is distinct from p_room_id or v_qr_enabled is not true then
    return jsonb_build_object('outcome', 'not_takeable');
  end if;

  -- Floor at zero under the lock: take only what is actually on hand right now.
  v_applied := least(p_qty, greatest(0, coalesce(v_qty, 0)));

  if v_applied > 0 then
    -- The same JSON note shape the route stamped before, so the Timeline still renders
    -- "Taken by <name> (room QR)" via humanizeChangeNote/parseRoomQrNote. Key order is
    -- irrelevant — that helper JSON.parses the note.
    v_notes := jsonb_build_object(
                 'kind', 'room_qr', 'action', 'consume', 'submitter', v_submitter
               )::text;
    perform apply_inventory_change(
      p_org, p_item, -v_applied, 'manual'::inventory_change_source_t,
      null, v_notes, null
    );
  end if;

  return jsonb_build_object(
    'outcome',   'ok',
    'deducted',  v_applied,
    'remaining', greatest(0, coalesce(v_qty, 0)) - v_applied,
    'capped',    v_applied < p_qty
  );
end $$;

-- Service-role bypasses grants; lock everyone else out explicitly (as the other
-- room_qr_* guest RPCs).
revoke all on function room_qr_consume(uuid, uuid, uuid, integer, text)
  from public, anon, authenticated;
