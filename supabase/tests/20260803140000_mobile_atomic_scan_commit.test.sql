\i supabase/tests/setup.sql
begin;
select plan(19);

-- Two tenants, two rooms in the first, and a soft-removed row: the fixture has
-- to be able to prove that a commit cannot reach across any of those seams.
do $$
declare
  v_org_a    uuid;
  v_owner_a  uuid;
  v_org_b    uuid;
  v_owner_b  uuid;
  v_bldg_a   uuid;
  v_room_a1  uuid;
  v_room_a2  uuid;
  v_bldg_b   uuid;
  v_room_b1  uuid;
  v_item_a1  uuid;
  v_item_a1b uuid;
  v_item_a2  uuid;
  v_item_gone uuid;
  v_item_b1  uuid;
begin
  select org_id, user_id into v_org_a, v_owner_a from test_make_org('scan_commit_a');
  select org_id, user_id into v_org_b, v_owner_b from test_make_org('scan_commit_b');

  insert into public.locations (organization_id, name)
    values (v_org_a, 'North shelter') returning id into v_bldg_a;
  insert into public.rooms (organization_id, location_id, name)
    values (v_org_a, v_bldg_a, 'Main stockroom') returning id into v_room_a1;
  insert into public.rooms (organization_id, location_id, name)
    values (v_org_a, v_bldg_a, 'Closet') returning id into v_room_a2;

  insert into public.locations (organization_id, name)
    values (v_org_b, 'Other shelter') returning id into v_bldg_b;
  insert into public.rooms (organization_id, location_id, name)
    values (v_org_b, v_bldg_b, 'Their stockroom') returning id into v_room_b1;

  insert into public.inventory_items (organization_id, room_id, display_name, quantity_on_hand)
    values (v_org_a, v_room_a1, 'Nitrile gloves', 10) returning id into v_item_a1;
  insert into public.inventory_items (organization_id, room_id, display_name, quantity_on_hand)
    values (v_org_a, v_room_a1, 'Bandages', 4) returning id into v_item_a1b;
  insert into public.inventory_items (organization_id, room_id, display_name, quantity_on_hand)
    values (v_org_a, v_room_a2, 'Soap', 7) returning id into v_item_a2;
  insert into public.inventory_items (organization_id, room_id, display_name, quantity_on_hand, removed_at)
    values (v_org_a, v_room_a1, 'Retired', 3, now()) returning id into v_item_gone;
  insert into public.inventory_items (organization_id, room_id, display_name, quantity_on_hand)
    values (v_org_b, v_room_b1, 'Their gloves', 99) returning id into v_item_b1;

  perform set_config('test.scan.org_a', v_org_a::text, true);
  perform set_config('test.scan.owner_a', v_owner_a::text, true);
  perform set_config('test.scan.owner_b', v_owner_b::text, true);
  perform set_config('test.scan.room_a1', v_room_a1::text, true);
  perform set_config('test.scan.room_a2', v_room_a2::text, true);
  perform set_config('test.scan.room_b1', v_room_b1::text, true);
  perform set_config('test.scan.item_a1', v_item_a1::text, true);
  perform set_config('test.scan.item_a1b', v_item_a1b::text, true);
  perform set_config('test.scan.item_a2', v_item_a2::text, true);
  perform set_config('test.scan.item_gone', v_item_gone::text, true);
  perform set_config('test.scan.item_b1', v_item_b1::text, true);
end $$;

-- ---------------------------------------------------------------------------
-- An unauthenticated caller gets nothing.
-- ---------------------------------------------------------------------------
select throws_ok(
  format(
    $$select public.commit_scan_count(%L::uuid, 'req-anon', '[]'::jsonb)$$,
    current_setting('test.scan.room_a1')
  ),
  'P0001',
  'forbidden: capability',
  'an unauthenticated caller cannot commit a count'
);

select test_set_auth_uid(current_setting('test.scan.owner_a')::uuid);

-- ---------------------------------------------------------------------------
-- Input validation happens before any write.
-- ---------------------------------------------------------------------------
select throws_ok(
  format(
    $$select public.commit_scan_count(%L::uuid, '  ', '[]'::jsonb)$$,
    current_setting('test.scan.room_a1')
  ),
  'P0001',
  'invalid: request identity is required',
  'a commit without a request identity is refused'
);

select throws_ok(
  format(
    $$select public.commit_scan_count(%L::uuid, 'req-notarray', '{}'::jsonb)$$,
    current_setting('test.scan.room_a1')
  ),
  'P0001',
  'invalid: lines must be an array',
  'lines must be an array'
);

select throws_ok(
  format(
    $$select public.commit_scan_count(%L::uuid, 'req-negative',
        jsonb_build_array(jsonb_build_object('inventory_item_id', %L, 'counted_quantity', -1)))$$,
    current_setting('test.scan.room_a1'), current_setting('test.scan.item_a1')
  ),
  'P0001',
  'invalid: counted_quantity must not be negative',
  'a negative count is refused'
);

select throws_ok(
  format(
    $$select public.commit_scan_count(%L::uuid, 'req-fraction',
        jsonb_build_array(jsonb_build_object('inventory_item_id', %L, 'counted_quantity', 2.5)))$$,
    current_setting('test.scan.room_a1'), current_setting('test.scan.item_a1')
  ),
  'P0001',
  'invalid: counted_quantity must be a whole number',
  'a fractional count is refused'
);

-- ---------------------------------------------------------------------------
-- Tenant and room scoping.
-- ---------------------------------------------------------------------------
select throws_ok(
  format(
    $$select public.commit_scan_count(%L::uuid, 'req-otherroom',
        jsonb_build_array(jsonb_build_object('inventory_item_id', %L, 'counted_quantity', 1)))$$,
    current_setting('test.scan.room_a1'), current_setting('test.scan.item_a2')
  ),
  'P0001',
  'not found: inventory item',
  'an item from a sibling room cannot be committed into this room'
);

select throws_ok(
  format(
    $$select public.commit_scan_count(%L::uuid, 'req-otherorg',
        jsonb_build_array(jsonb_build_object('inventory_item_id', %L, 'counted_quantity', 1)))$$,
    current_setting('test.scan.room_a1'), current_setting('test.scan.item_b1')
  ),
  'P0001',
  'not found: inventory item',
  'an item from another organization cannot be committed'
);

select throws_ok(
  format(
    $$select public.commit_scan_count(%L::uuid, 'req-otherorgroom', '[]'::jsonb)$$,
    current_setting('test.scan.room_b1')
  ),
  'P0001',
  'not found: room',
  'another organization''s room cannot receive a commit'
);

select throws_ok(
  format(
    $$select public.commit_scan_count(%L::uuid, 'req-removed',
        jsonb_build_array(jsonb_build_object('inventory_item_id', %L, 'counted_quantity', 1)))$$,
    current_setting('test.scan.room_a1'), current_setting('test.scan.item_gone')
  ),
  'P0001',
  'not found: inventory item',
  'a soft-removed row cannot be counted'
);

-- ---------------------------------------------------------------------------
-- A real commit.
-- ---------------------------------------------------------------------------
select is(
  (
    select public.commit_scan_count(
      current_setting('test.scan.room_a1')::uuid,
      'req-commit-1',
      jsonb_build_array(
        jsonb_build_object('inventory_item_id', current_setting('test.scan.item_a1'),
                           'counted_quantity', 8),
        -- Already correct: counted, but nothing to write.
        jsonb_build_object('inventory_item_id', current_setting('test.scan.item_a1b'),
                           'counted_quantity', 4)
      )
    ) ->> 'line_count'
  ),
  '2',
  'the receipt counts every confirmed line'
);

select is(
  (select quantity_on_hand from public.inventory_items
    where id = current_setting('test.scan.item_a1')::uuid),
  8,
  'the confirmed count is applied to the counted row'
);

select is(
  (select quantity_on_hand from public.inventory_items
    where id = current_setting('test.scan.item_a1b')::uuid),
  4,
  'a line already at its counted quantity is left alone'
);

select is(
  (
    select jsonb_array_length(receipt -> 'applied') from public.scan_commits
     where request_id = 'req-commit-1'
  ),
  1,
  'only the line that actually moved is recorded as applied'
);

-- A confirmed count is a person's assertion, not a camera write. Recording it as
-- 'camera' would both be untrue and be refused outright by
-- apply_inventory_change_v2, which reserves that source for the review path.
select is(
  (
    select source::text from public.inventory_changes
     where inventory_item_id = current_setting('test.scan.item_a1')::uuid
     order by created_at desc limit 1
  ),
  'manual',
  'a confirmed scan count is attributed to the person, not to the camera'
);

-- ---------------------------------------------------------------------------
-- Replay. The durable capture queue retries under a stable key; a retry must
-- return the first answer rather than counting the shelf twice.
-- ---------------------------------------------------------------------------
select is(
  (
    select public.commit_scan_count(
      current_setting('test.scan.room_a1')::uuid,
      'req-commit-1',
      jsonb_build_array(
        jsonb_build_object('inventory_item_id', current_setting('test.scan.item_a1'),
                           'counted_quantity', 8)
      )
    ) ->> 'replayed'
  ),
  'true',
  'a replayed commit is reported as a replay'
);

select is(
  (select quantity_on_hand from public.inventory_items
    where id = current_setting('test.scan.item_a1')::uuid),
  8,
  'a replayed commit does not apply the change a second time'
);

select is(
  (select count(*)::int from public.scan_commits where request_id = 'req-commit-1'),
  1,
  'a replayed commit does not create a second ledger row'
);

-- ---------------------------------------------------------------------------
-- All-or-nothing: a bad line anywhere in the array rolls the whole commit back.
-- ---------------------------------------------------------------------------
select throws_ok(
  format(
    $$select public.commit_scan_count(%L::uuid, 'req-partial',
        jsonb_build_array(
          jsonb_build_object('inventory_item_id', %L, 'counted_quantity', 1),
          jsonb_build_object('inventory_item_id', %L, 'counted_quantity', 1)
        ))$$,
    current_setting('test.scan.room_a1'),
    current_setting('test.scan.item_a1'),
    current_setting('test.scan.item_b1')
  ),
  'P0001',
  'not found: inventory item',
  'a cross-tenant line aborts the whole commit'
);

select is(
  (select quantity_on_hand from public.inventory_items
    where id = current_setting('test.scan.item_a1')::uuid),
  8,
  'the earlier line in an aborted commit is rolled back'
);

select * from finish();
rollback;
