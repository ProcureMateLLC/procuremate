\i supabase/tests/setup.sql
begin;
select plan(8);

-- ---------------------------------------------------------------------------
-- Location management RPCs (Location Spec v1 §5.4) — migration 0073.
-- ---------------------------------------------------------------------------

select has_function('public', 'create_room', ARRAY['text','uuid'], 'create_room present');
select has_function('public', 'rename_room', ARRAY['uuid', 'text'], 'rename_room present');
select has_function('public', 'delete_room', ARRAY['uuid'], 'delete_room present');
select has_function(
  'public', 'set_room_camera', ARRAY['uuid', 'uuid'], 'set_room_camera present'
);

-- Authenticated owner creates + renames a location.
do $$
declare v_org uuid; v_user uuid; v_loc uuid;
begin
  select org_id, user_id into v_org, v_user from test_make_org('LocMgmt');
  perform set_config('test.org', v_org::text, true);
  perform set_config('test.user', v_user::text, true);
  perform test_set_auth_uid(v_user);
  v_loc := create_room('Medication room');
  perform rename_room(v_loc, 'Med room');
  perform set_config('test.loc', v_loc::text, true);
end $$;

-- Fixture item in the location (postgres bypasses the RLS/RPC write gate).
set local role postgres;
do $$
declare v_item uuid;
begin
  insert into inventory_items
    (organization_id, display_name, room_id, quantity_on_hand, source_breakdown)
  values
    (current_setting('test.org')::uuid, 'Gauze', current_setting('test.loc')::uuid, 5, '{}'::jsonb)
  returning id into v_item;
  perform set_config('test.item', v_item::text, true);
end $$;

-- Back to the authenticated owner for the remaining management calls.
do $$ begin perform test_set_auth_uid(current_setting('test.user')::uuid); end $$;

select is(
  (select name from rooms where id = current_setting('test.loc')::uuid),
  'Med room',
  'rename_room updates the name'
);

select throws_ok(
  $$ select create_room('med room') $$,
  'P0001', null,
  'create_room rejects a duplicate (case-insensitive) name'
);

-- Delete the location; its item must fall back to Unassigned (§2.4).
do $$ begin perform delete_room(current_setting('test.loc')::uuid); end $$;

select is(
  (select count(*)::int from rooms where id = current_setting('test.loc')::uuid),
  0,
  'delete_room removes the location'
);

select is(
  (select lower(l.name) from inventory_items ii
     join rooms l on l.id = ii.room_id
    where ii.id = current_setting('test.item')::uuid),
  'unassigned',
  'a deleted location''s items fall back to Unassigned'
);

select * from finish();
rollback;
