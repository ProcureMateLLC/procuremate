\i supabase/tests/setup.sql
begin;
select plan(6);

-- ---------------------------------------------------------------------------
-- Location Spec v1 §2.3/§2.4 — inventory_items.location_id retrofit (0072).
-- ---------------------------------------------------------------------------

-- 1) The new column exists and is a real FK to locations.
select has_column('inventory_items', 'room_id');
select col_is_fk('inventory_items', 'room_id');

-- 2) ensure_unassigned_room creates the catch-all location on first call.
select lives_ok(
  $$ select ensure_unassigned_room((select org_id from test_make_org('Loc Fixture'))) $$,
  'ensure_unassigned_room runs for a fresh org'
);

-- 3) It is idempotent: a second call returns the same row, no duplicate.
do $$
declare
  v_org  uuid;
  v_a    uuid;
  v_b    uuid;
begin
  select org_id into v_org from test_make_org('Idem Fixture');
  v_a := ensure_unassigned_room(v_org);
  v_b := ensure_unassigned_room(v_org);
  perform set_config('test.ua_a', v_a::text, true);
  perform set_config('test.ua_b', v_b::text, true);
  perform set_config('test.ua_org', v_org::text, true);
end $$;

select is(
  current_setting('test.ua_a'),
  current_setting('test.ua_b'),
  'ensure_unassigned_room is idempotent (same id on repeat)'
);
select is(
  (select count(*)::int from rooms
     where organization_id = current_setting('test.ua_org')::uuid
       and lower(name) = 'unassigned'),
  1,
  'exactly one Unassigned room after repeated calls'
);

-- 4) The location-aware create RPC is registered with the new 6-arg signature.
select has_function(
  'create_inventory_item',
  array['uuid','text','integer','inventory_change_source_t','uuid','uuid'],
  'create_inventory_item is room-aware (p_room_id)'
);

select * from finish();
rollback;
