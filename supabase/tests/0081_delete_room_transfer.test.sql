\i supabase/tests/setup.sql
begin;
select plan(7);

-- ---------------------------------------------------------------------------
-- Location System v2 — Stage 3: delete_room reassigns items to Unassigned, and
-- CONSOLIDATES a product that already exists in Unassigned as an audited
-- Transfer (one transfers row + two linked inventory_changes), soft-removing the
-- emptied source. Items with no consolidation target are simply repointed.
-- ---------------------------------------------------------------------------

select function_returns('public', 'delete_room', ARRAY['uuid'], 'jsonb', 'delete_room returns jsonb');

-- Org + building + two source rooms, created via the RPCs as the owner.
do $$
declare v_org uuid; v_user uuid; v_b uuid; v_s1 uuid; v_s2 uuid;
begin
  select org_id, user_id into v_org, v_user from test_make_org('DelRoom');
  perform set_config('test.org', v_org::text, true);
  perform set_config('test.user', v_user::text, true);
  perform test_set_auth_uid(v_user);
  v_b  := create_building('Main building');
  v_s1 := create_room('Storage', v_b);
  v_s2 := create_room('Annex', v_b);
  perform set_config('test.s1', v_s1::text, true);
  perform set_config('test.s2', v_s2::text, true);
end $$;

-- Seed (postgres bypasses the write gate):
--  * a canonical-less "Misc" item in Storage (repoint path),
--  * a canonical "Gloves" product already in Unassigned (qty 3) AND in Annex
--    (qty 5) — deleting Annex must consolidate into Unassigned.
set local role postgres;
do $$
declare v_can uuid; v_unassigned uuid; v_misc uuid; v_dest uuid; v_src uuid;
begin
  v_unassigned := ensure_unassigned_room(current_setting('test.org')::uuid);
  perform set_config('test.unassigned', v_unassigned::text, true);

  insert into inventory_items
    (organization_id, display_name, room_id, quantity_on_hand, source_breakdown)
    values (current_setting('test.org')::uuid, 'Misc box',
            current_setting('test.s1')::uuid, 2, '{}'::jsonb)
    returning id into v_misc;
  perform set_config('test.misc', v_misc::text, true);

  insert into canonical_items (canonical_name, vertical, category)
    values ('Nitrile gloves', 'other', 'ppe') returning id into v_can;
  insert into inventory_items
    (organization_id, canonical_item_id, display_name, room_id, quantity_on_hand, source_breakdown)
    values (current_setting('test.org')::uuid, v_can, 'Nitrile gloves',
            v_unassigned, 3, '{}'::jsonb)
    returning id into v_dest;
  insert into inventory_items
    (organization_id, canonical_item_id, display_name, room_id, quantity_on_hand, source_breakdown)
    values (current_setting('test.org')::uuid, v_can, 'Nitrile gloves',
            current_setting('test.s2')::uuid, 5, '{}'::jsonb)
    returning id into v_src;
  perform set_config('test.dest', v_dest::text, true);
  perform set_config('test.src', v_src::text, true);
end $$;

-- Delete both rooms as the authenticated owner.
do $$
begin
  perform test_set_auth_uid(current_setting('test.user')::uuid);
  perform delete_room(current_setting('test.s1')::uuid);
  perform delete_room(current_setting('test.s2')::uuid);
end $$;
set local role postgres;

-- Repoint path: the canonical-less item lands in Unassigned, untouched quantity.
select is(
  (select room_id from inventory_items where id = current_setting('test.misc')::uuid),
  current_setting('test.unassigned')::uuid,
  'a canonical-less item is repointed to Unassigned'
);

-- Consolidation path: the destination record absorbs the moved stock (3 + 5 = 8).
select is(
  (select quantity_on_hand from inventory_items where id = current_setting('test.dest')::uuid),
  8,
  'an existing Unassigned record absorbs the deleted room''s stock'
);

select is(
  (select removed_at is not null from inventory_items where id = current_setting('test.src')::uuid),
  true,
  'the emptied source record is soft-removed after consolidation'
);

-- The source room is deleted by delete_room, which nulls transfers.from_room_id
-- (FK on delete set null) — so the move is identified by destination + product +
-- quantity, with the source room preserved in the note.
select is(
  (select count(*)::int from transfers
     where organization_id = current_setting('test.org')::uuid
       and to_room_id = current_setting('test.unassigned')::uuid
       and to_item_id = current_setting('test.dest')::uuid
       and quantity = 5
       and notes = 'Room "Annex" deleted'),
  1,
  'consolidation is recorded as one Transfer event (source room captured in the note)'
);

select is(
  (select count(*)::int from inventory_changes
     where organization_id = current_setting('test.org')::uuid
       and transfer_id is not null),
  2,
  'both balance rows are linked to the consolidation transfer'
);

-- Both rooms are gone.
select is(
  (select count(*)::int from rooms
     where id in (current_setting('test.s1')::uuid, current_setting('test.s2')::uuid)),
  0,
  'delete_room removes both rooms'
);

select * from finish();
rollback;
