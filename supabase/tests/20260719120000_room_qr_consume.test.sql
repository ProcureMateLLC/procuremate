\i supabase/tests/setup.sql
begin;
select plan(8);

-- room_qr_consume exists with the expected signature.
select has_function('public', 'room_qr_consume',
  ARRAY['uuid','uuid','uuid','integer','text'],
  'room_qr_consume present');

-- Denied to the authenticated role (service-role-only, like the other guest RPCs).
select ok(
  not has_function_privilege('authenticated',
    'public.room_qr_consume(uuid,uuid,uuid,integer,text)', 'EXECUTE'),
  'room_qr_consume denies authenticated caller');
select ok(
  not has_function_privilege('anon',
    'public.room_qr_consume(uuid,uuid,uuid,integer,text)', 'EXECUTE'),
  'room_qr_consume denies anon caller');

-- Fixture: one org, one QR-enabled room, one item with 3 on hand.
do $$
declare v_org uuid; v_user uuid; v_loc uuid; v_room uuid; v_can uuid; v_item uuid;
begin
  select org_id, user_id into v_org, v_user from test_make_org('ConsumeTest');
  insert into locations (organization_id, name) values (v_org, 'Bldg') returning id into v_loc;
  insert into rooms (organization_id, location_id, name, qr_enabled)
    values (v_org, v_loc, 'Closet', true) returning id into v_room;
  insert into canonical_items (canonical_name, vertical, category)
    values ('Soap', 'other', 'consumable') returning id into v_can;
  insert into inventory_items
    (organization_id, canonical_item_id, display_name, room_id, quantity_on_hand, source_breakdown)
    values (v_org, v_can, 'Soap', v_room, 3, '{}'::jsonb) returning id into v_item;
  -- Stash the ids for the assertions below (temp table dropped at rollback).
  create temporary table _t (org uuid, room uuid, item uuid) on commit drop;
  insert into _t values (v_org, v_room, v_item);
end $$;

-- Act as the service role for the RPC calls. auth.role() reads the singular
-- request.jwt.claim.role GUC (before the JSON blob), so setting that is enough — no
-- `set local role`, which would block access to the postgres-owned temp table _t.
select set_config('request.jwt.claim.role', 'service_role', true);

-- Over-ask (9 requested, 3 on hand): floors to 3, never negative, reports capped.
select is(
  (select room_qr_consume(org, room, item, 9, 'Maria') from _t)->>'deducted',
  '3',
  'over-ask deducts only what is on hand (floored)');
select is(
  (select quantity_on_hand from inventory_items where id = (select item from _t)),
  0,
  'over-ask leaves on-hand at 0, never negative');

-- A second take when nothing is left: deducts 0, stays at 0 (the concurrent-race case).
select is(
  (select room_qr_consume(org, room, item, 1, 'Maria') from _t)->>'deducted',
  '0',
  'take on an empty shelf deducts 0');
select is(
  (select quantity_on_hand from inventory_items where id = (select item from _t)),
  0,
  'take on an empty shelf keeps on-hand at 0 (never negative)');

-- A take against a different room id is refused (grant is bound to the scanned room).
select is(
  (select room_qr_consume(org, gen_random_uuid(), item, 1, 'Maria') from _t)->>'outcome',
  'not_takeable',
  'take against a different room is not takeable');

select * from finish();
rollback;
