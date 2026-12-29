-- =============================================================================
-- Location System v2 — Stage 3: delete-room reassignment as an audited transfer.
-- (docs/specs/location-system-v2.md — "Audit-lifecycle" outstanding item.)
--
-- Deleting a room relocates its items to the org's "Unassigned" room. The old
-- delete_room just repointed inventory_items.room_id, which (a) left no trail and
-- (b) could create a DUPLICATE record when Unassigned already held the same
-- product. delete_room now:
--
--   * Consolidates each item into an existing Unassigned record for the same
--     product when one exists — recorded as a real Transfer (one transfers row +
--     two linked inventory_changes) so the move shows as one line on the Changes
--     tab and burn math excludes it. The emptied source record is soft-removed.
--   * Otherwise repoints the record into Unassigned (nothing to consolidate).
--   * Returns { reassigned, merged, to_room } so the API route can write the
--     `room_deleted` audit entry with an accurate count.
--
-- The lifecycle audit row itself is written by the API route via the audit()
-- helper (consistent with camera/zone mutations), using the 0080 enum values.
-- =============================================================================

-- Return type changes void → jsonb, so drop-then-create (CREATE OR REPLACE cannot
-- change a function's return type).
drop function if exists delete_room(uuid);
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

  v_unassigned := ensure_unassigned_room(v_org);
  -- The source room is deleted at the end, which nulls transfers.from_room_id
  -- (FK on delete set null), so capture the room name in the note to keep the
  -- trail readable ("Room \"Annex\" deleted").
  v_note := 'Room "' || v_room_name || '" deleted';

  for rec in
    select id, canonical_item_id, display_name, quantity_on_hand
      from inventory_items
     where organization_id = v_org and room_id = p_id and removed_at is null
  loop
    v_reassigned := v_reassigned + 1;

    -- Only consolidate when the product is identifiable and there is stock to move
    -- into an EXISTING Unassigned record for the same product.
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

      -- Soft-remove the now-empty source AND move it out of the room so nothing
      -- references p_id when it is dropped below (don't lean on the FK's
      -- on-delete behavior).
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

revoke all on function delete_room(uuid) from public, anon;
grant execute on function delete_room(uuid) to authenticated;
