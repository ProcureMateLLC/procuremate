\i supabase/tests/setup.sql
begin;
select plan(11);

-- ---------------------------------------------------------------------------
-- PM-540: merge_inventory_skus moves the merged-away product's watched stores
-- to the survivor, so the weekly sweep never switches them off as orphans.
-- Where both products watch the same store, one row survives, on if either
-- product was watching it.
-- ---------------------------------------------------------------------------

-- Org + building + two rooms, created via RPCs as the owner.
do $$
declare v_org uuid; v_user uuid; v_b uuid; v_r1 uuid; v_r2 uuid;
begin
  select org_id, user_id into v_org, v_user from test_make_org('MergeWatches');
  perform set_config('test.mw.org', v_org::text, true);
  perform set_config('test.mw.user', v_user::text, true);
  perform test_set_auth_uid(v_user);
  v_b  := create_building('Main building');
  v_r1 := create_room('Pantry', v_b);
  v_r2 := create_room('Annex', v_b);
  perform set_config('test.mw.r1', v_r1::text, true);
  perform set_config('test.mw.r2', v_r2::text, true);
end $$;

-- Seed as postgres (members cannot write price_watches directly):
--  * survivor S stocked in the Pantry, loser L in the Annex (the repoint path);
--  * only L watches store V (with a past check) and, switched off, store Y;
--  * both watch store W (L on, S off) and store X (L off, S on).
set local role postgres;
do $$
declare
  v_org uuid := current_setting('test.mw.org')::uuid;
  v_s uuid; v_l uuid;
  v_v uuid; v_w uuid; v_x uuid; v_y uuid;
  v_watch uuid;
begin
  insert into canonical_items (canonical_name, vertical, category)
    values ('Merge watch survivor', 'other', 'consumable') returning id into v_s;
  insert into canonical_items (canonical_name, vertical, category)
    values ('Merge watch loser', 'other', 'consumable') returning id into v_l;
  perform set_config('test.mw.survivor', v_s::text, true);
  perform set_config('test.mw.loser', v_l::text, true);

  insert into inventory_items
    (organization_id, canonical_item_id, display_name, room_id, quantity_on_hand, source_breakdown)
    values (v_org, v_s, 'Gloves', current_setting('test.mw.r1')::uuid, 10, '{"manual":10}'::jsonb);
  insert into inventory_items
    (organization_id, canonical_item_id, display_name, room_id, quantity_on_hand, source_breakdown)
    values (v_org, v_l, 'Glove', current_setting('test.mw.r2')::uuid, 4, '{"manual":4}'::jsonb);

  insert into vendors (organization_id, name) values (v_org, 'Store V') returning id into v_v;
  insert into vendors (organization_id, name) values (v_org, 'Store W') returning id into v_w;
  insert into vendors (organization_id, name) values (v_org, 'Store X') returning id into v_x;
  insert into vendors (organization_id, name) values (v_org, 'Store Y') returning id into v_y;
  perform set_config('test.mw.v', v_v::text, true);
  perform set_config('test.mw.w', v_w::text, true);
  perform set_config('test.mw.x', v_x::text, true);
  perform set_config('test.mw.y', v_y::text, true);

  insert into price_watches
    (organization_id, canonical_item_id, vendor_id, watching, last_attempt_at, last_check_cost_micros)
    values (v_org, v_l, v_v, true, now() - interval '3 days', 31000)
    returning id into v_watch;
  perform set_config('test.mw.watch_v', v_watch::text, true);
  insert into price_watches (organization_id, canonical_item_id, vendor_id, watching)
    values (v_org, v_l, v_y, false);
  insert into price_watches (organization_id, canonical_item_id, vendor_id, watching)
    values (v_org, v_l, v_w, true);
  insert into price_watches (organization_id, canonical_item_id, vendor_id, watching)
    values (v_org, v_s, v_w, false)
    returning id into v_watch;
  perform set_config('test.mw.watch_w_survivor', v_watch::text, true);
  insert into price_watches (organization_id, canonical_item_id, vendor_id, watching)
    values (v_org, v_l, v_x, false);
  insert into price_watches (organization_id, canonical_item_id, vendor_id, watching)
    values (v_org, v_s, v_x, true);
end $$;

-- Another workspace stocks and watches the same (shared catalog) loser product.
do $$
declare v_org_b uuid; v_user_b uuid; v_vendor_b uuid;
begin
  select org_id, user_id into v_org_b, v_user_b from test_make_org('MergeWatchesOther');
  perform set_config('test.mw.org_b', v_org_b::text, true);
  insert into inventory_items
    (organization_id, canonical_item_id, display_name, quantity_on_hand, source_breakdown)
    values (v_org_b, current_setting('test.mw.loser')::uuid, 'Glove', 7, '{"manual":7}'::jsonb);
  insert into vendors (organization_id, name) values (v_org_b, 'Other store')
    returning id into v_vendor_b;
  insert into price_watches (organization_id, canonical_item_id, vendor_id)
    values (v_org_b, current_setting('test.mw.loser')::uuid, v_vendor_b);
end $$;

-- 1. The owner merges L into S.
do $$ begin perform test_set_auth_uid(current_setting('test.mw.user')::uuid); end $$;
select lives_ok(
  format('select merge_inventory_skus(%L::uuid, %L::uuid)',
         current_setting('test.mw.loser'), current_setting('test.mw.survivor')),
  'owner can merge the loser product into the survivor');

-- Read back as the table owner, across both workspaces.
reset role;

-- 2. Nothing in the workspace is left keyed on the merged-away product.
select is(
  (select count(*)::int from price_watches
    where organization_id = current_setting('test.mw.org')::uuid
      and canonical_item_id = current_setting('test.mw.loser')::uuid),
  0, 'no watch in the workspace is left on the merged-away product');

-- 3-4. A store only the loser watched moves, still on, with its history.
select ok(
  (select watching and canonical_item_id = current_setting('test.mw.survivor')::uuid
     from price_watches where id = current_setting('test.mw.watch_v')::uuid),
  'a store only the loser watched is now watched on the survivor');
select ok(
  (select last_attempt_at is not null and last_check_cost_micros = 31000
     from price_watches where id = current_setting('test.mw.watch_v')::uuid),
  'the moved watch keeps its check history');

-- 5-6. Both watched W (loser on, survivor off): one row, the survivor's, on.
select is(
  (select count(*)::int from price_watches
    where organization_id = current_setting('test.mw.org')::uuid
      and canonical_item_id = current_setting('test.mw.survivor')::uuid
      and vendor_id = current_setting('test.mw.w')::uuid),
  1, 'a store both products watched leaves one row');
select ok(
  (select watching from price_watches where id = current_setting('test.mw.watch_w_survivor')::uuid),
  'that row is the survivor''s, switched on because the loser was watching');

-- 7-8. Both watched X (loser off, survivor on): one row, still on.
select is(
  (select count(*)::int from price_watches
    where organization_id = current_setting('test.mw.org')::uuid
      and canonical_item_id = current_setting('test.mw.survivor')::uuid
      and vendor_id = current_setting('test.mw.x')::uuid),
  1, 'a collision the survivor was watching leaves one row');
select ok(
  (select watching from price_watches
    where organization_id = current_setting('test.mw.org')::uuid
      and canonical_item_id = current_setting('test.mw.survivor')::uuid
      and vendor_id = current_setting('test.mw.x')::uuid),
  'a store the survivor watched stays watched when the loser had switched it off');

-- 9. A switched-off watch moves as it is.
select is(
  (select watching from price_watches
    where organization_id = current_setting('test.mw.org')::uuid
      and canonical_item_id = current_setting('test.mw.survivor')::uuid
      and vendor_id = current_setting('test.mw.y')::uuid),
  false, 'a switched-off watch moves to the survivor still off');

-- 10. The survivor carries exactly the four stores.
select is(
  (select count(*)::int from price_watches
    where organization_id = current_setting('test.mw.org')::uuid
      and canonical_item_id = current_setting('test.mw.survivor')::uuid),
  4, 'the survivor carries one watch per store, and nothing is duplicated');

-- 11. The merge is org-scoped: the other workspace's watch stays put.
select is(
  (select count(*)::int from price_watches
    where organization_id = current_setting('test.mw.org_b')::uuid
      and canonical_item_id = current_setting('test.mw.loser')::uuid),
  1, 'another workspace''s watch on the same catalog product is untouched');

select * from finish();
rollback;
