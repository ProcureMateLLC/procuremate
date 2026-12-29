\i supabase/tests/setup.sql
begin;
select plan(11);

-- Both RPCs exist with the expected signatures.
select has_function('public', 'search_inventory_fuzzy',
  ARRAY['uuid','text','integer'], 'search_inventory_fuzzy present');
select has_function('public', 'items_in_location',
  ARRAY['uuid','text','integer'], 'items_in_location present');

-- ── seed two orgs; stash their ids in transaction-local GUCs so the assertions
-- can read them after the role switches to `authenticated` (a temp table created
-- here as postgres would be unreadable by the authenticated role — see 0073). ──
do $$
declare
  v_org  uuid; v_user  uuid;
  v_org2 uuid; v_user2 uuid;
  v_loc  uuid; v_building uuid;
begin
  select org_id, user_id into v_org,  v_user  from test_make_org('FuzzOrg');
  select org_id, user_id into v_org2, v_user2 from test_make_org('OtherOrg');

  -- Rooms live under a building now (Location System v2). Seed a building, then
  -- the two rooms the fuzzy reverse-lookup matches by name.
  insert into locations (organization_id, name) values (v_org, 'Main building') returning id into v_building;
  insert into rooms (organization_id, location_id, name) values (v_org, v_building, 'Bedroom') returning id into v_loc;
  insert into rooms (organization_id, location_id, name) values (v_org, v_building, 'Kitchen');

  -- Title-cased name (as the app stores it) to prove case-insensitive matching.
  insert into inventory_items (organization_id, display_name, quantity_on_hand, reorder_point, room_id)
    values (v_org, 'Bed Frames', 24, 10, v_loc);
  -- A removed item that must never surface.
  insert into inventory_items (organization_id, display_name, quantity_on_hand, room_id, removed_at)
    values (v_org, 'Old Cot', 3, v_loc, now());
  -- Other org's same-named item must never leak across the tenant boundary.
  insert into inventory_items (organization_id, display_name, quantity_on_hand)
    values (v_org2, 'Bed Frames', 99);

  perform set_config('test.fuzz_org',  v_org::text,  true);
  perform set_config('test.other_org', v_org2::text, true);

  -- Assertions run as the FuzzOrg user so RLS (SECURITY INVOKER) is active.
  perform test_set_auth_uid(v_user);
end $$;

-- Fuzzy: lowercase no-space query finds the title-cased "Bed Frames".
select is(
  (select count(*)::int from search_inventory_fuzzy(
     current_setting('test.fuzz_org')::uuid, 'bedframe', 20)),
  1, 'fuzzy "bedframe" finds "Bed Frames"');

-- Location surfaced on the hit.
select is(
  (select location from search_inventory_fuzzy(
     current_setting('test.fuzz_org')::uuid, 'bed frames', 20) limit 1),
  'Bedroom', 'hit carries its location name');

-- Typo tolerance (a realistic single-char typo: dropped "e". similarity ~0.62,
-- clears the 0.25 threshold — verified against pg_trgm on PG 17).
select is(
  (select count(*)::int from search_inventory_fuzzy(
     current_setting('test.fuzz_org')::uuid, 'bed frams', 20)),
  1, 'fuzzy tolerates the "bed frams" typo');

-- Removed items excluded.
select is(
  (select count(*)::int from search_inventory_fuzzy(
     current_setting('test.fuzz_org')::uuid, 'cot', 20)),
  0, 'removed items never returned');

-- RLS isolation: a FOREIGN org id returns nothing (RLS filters the rows out).
select is(
  (select count(*)::int from search_inventory_fuzzy(
     current_setting('test.other_org')::uuid, 'bed frames', 20)),
  0, 'foreign org id yields no rows under RLS');

-- Reverse lookup matches the room.
select is(
  ((items_in_location(
     current_setting('test.fuzz_org')::uuid, 'bedroom', 50)) ->> 'matched')::boolean,
  true, 'items_in_location matches "bedroom"');

-- Reverse lookup returns the room's one non-removed item.
select is(
  jsonb_array_length((items_in_location(
     current_setting('test.fuzz_org')::uuid, 'bedroom', 50)) -> 'items'),
  1, 'Bedroom returns its one non-removed item');

-- Reverse miss path: an unknown room reports matched=false (powers Mate's
-- self-correction). 'garage' has 0 trigram similarity to Bedroom/Kitchen.
select is(
  ((items_in_location(
     current_setting('test.fuzz_org')::uuid, 'garage', 50)) ->> 'matched')::boolean,
  false, 'unknown room reports matched=false');

-- ...and surfaces the org's actual rooms so the caller can self-correct.
select is(
  jsonb_array_length((items_in_location(
     current_setting('test.fuzz_org')::uuid, 'garage', 50)) -> 'available'),
  2, 'miss returns the org''s available rooms (Bedroom, Kitchen)');

select finish();
rollback;
