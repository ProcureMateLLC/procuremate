\i supabase/tests/setup.sql
begin;
select plan(2);

-- ---------------------------------------------------------------------------
-- Location System v2 — Stage 7: move_room_to_building relocates a room across
-- buildings. The drag-to-reorder RPCs this file also covered, reorder_buildings
-- and reorder_rooms, were dropped in 20261101141100.
-- ---------------------------------------------------------------------------

select has_function(
  'public', 'move_room_to_building', ARRAY['uuid', 'uuid'], 'move_room_to_building present'
);

do $$
declare v_org uuid; v_user uuid; v_b1 uuid; v_b2 uuid; v_r1 uuid;
begin
  select org_id, user_id into v_org, v_user from test_make_org('Reorder');
  perform set_config('test.org', v_org::text, true);
  perform test_set_auth_uid(v_user);
  v_b1 := create_building('Building A');
  v_b2 := create_building('Building B');
  v_r1 := create_room('Central supply', v_b1);
  perform create_room('Med room', v_b1);
  perform set_config('test.b2', v_b2::text, true);
  perform set_config('test.r1', v_r1::text, true);

  -- Move Central supply into Building B.
  perform move_room_to_building(v_r1, v_b2);
end $$;

select is(
  (select location_id from rooms where id = current_setting('test.r1')::uuid),
  current_setting('test.b2')::uuid,
  'move_room_to_building relocates the room to the target building'
);

select * from finish();
rollback;
