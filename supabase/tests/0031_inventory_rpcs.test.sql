\i supabase/tests/setup.sql
begin;
select plan(19);

-- Every RPC exists
-- Signature gained p_location_id in migration 0072 (Location Spec v1 §2.3).
select has_function('public', 'create_inventory_item',
  ARRAY['uuid','text','integer','inventory_change_source_t','uuid','uuid'],
  'create_inventory_item present');
select has_function('public', 'apply_inventory_change_v2',
  ARRAY['uuid','integer','inventory_change_source_t','jsonb'],
  'apply_inventory_change_v2 present');
select has_function('public', 'soft_remove_inventory_item',
  ARRAY['uuid','text'], 'soft_remove_inventory_item present');
-- Signature gained p_brand in migration 0084 (inventory item brand), then
-- p_clear in 20260727182834 (explicit "blank this field" semantics).
select has_function('public', 'update_inventory_metadata',
  ARRAY['uuid','text','text','uuid','integer','text','text','text','uuid','text[]','text'],
  'update_inventory_metadata present');
select has_function('public', 'confirm_invoice_parse',
  ARRAY['uuid','jsonb'], 'confirm_invoice_parse present');
select has_function('public', 'accept_vision_detection',
  ARRAY['uuid','jsonb'], 'accept_vision_detection present');
select has_function('public', 'resolve_conflict',
  ARRAY['uuid','jsonb'], 'resolve_conflict present');
select has_function('public', 'upsert_item_identifier',
  ARRAY['uuid','identifier_type_t','text','uuid','text'],
  'upsert_item_identifier present');
select has_function('public', 'resolve_identifier',
  ARRAY['text','identifier_type_t'], 'resolve_identifier present');
select has_function('public', 'propose_reorder_threshold',
  ARRAY['uuid','integer','jsonb'], 'propose_reorder_threshold present');
select has_function('public', 'confirm_reorder_threshold',
  ARRAY['uuid','integer'], 'confirm_reorder_threshold present');

-- Behavior gates (6 additional tests)
do $$
declare v_org uuid; v_user uuid; v_item uuid; v_cat uuid;
begin
  select org_id, user_id into v_org, v_user from test_make_org('GateTest');
  -- Insert into canonical_items while still running as postgres (before auth switch)
  insert into canonical_items (canonical_name, vertical, category)
    values ('Gauze', 'other', 'consumable') returning id into v_cat;
  perform test_set_auth_uid(v_user);
  v_item := create_inventory_item(v_cat, 'Gauze', 5, 'manual', null);
end $$;

prepare ci_no_canon as
  select create_inventory_item(null, 'X', 1, 'manual', null);
select throws_ok('execute ci_no_canon', 'P0001', null, 'create_inventory_item rejects null canonical_item_id');

prepare ci_camera as
  select create_inventory_item(gen_random_uuid(), 'X', 1, 'camera', null);
select throws_ok('execute ci_camera', 'P0001', null, 'create_inventory_item rejects camera source');

prepare apply_bad_invoice as
  select apply_inventory_change_v2(
    (select id from inventory_items where display_name='Gauze' limit 1),
    1, 'purchased',
    jsonb_build_object('kind','invoice','ref_id', gen_random_uuid())
  );
select throws_ok('execute apply_bad_invoice', 'P0001', null, 'invoice proof rejects unknown invoice');

prepare apply_user_stated_camera as
  select apply_inventory_change_v2(
    (select id from inventory_items where display_name='Gauze' limit 1),
    1, 'camera',
    jsonb_build_object('kind','user_stated','ref_id', null)
  );
select throws_ok('execute apply_user_stated_camera', 'P0001', null, 'user_stated rejects camera source');

do $$ begin
  perform soft_remove_inventory_item((select id from inventory_items where display_name='Gauze'), 'test');
end $$;
prepare sr_twice as
  select soft_remove_inventory_item((select id from inventory_items where display_name='Gauze'), 'again');
select throws_ok('execute sr_twice', 'P0001', null, 'soft_remove rejects already-removed item');

-- update_inventory_metadata writes reorder_point (migration 0032 added the
-- 5th optional arg so the bulk PATCH set_reorder_point path could call it).
-- We re-use the GateTest org's soft-removed Gauze item by creating a fresh
-- one in the same tenant — we're already authenticated as the GateTest user.
do $$
declare v_item uuid; v_cat uuid;
begin
  v_cat := (select id from canonical_items where canonical_name = 'Gauze' limit 1);
  v_item := create_inventory_item(v_cat, 'Bandages', 0, 'manual', null);
  perform update_inventory_metadata(v_item, null, null, null, 42);
end $$;
select is(
  (select reorder_point from inventory_items where display_name = 'Bandages' limit 1),
  42,
  'update_inventory_metadata writes reorder_point'
);

-- p_clear blanks ONLY the named column. Every parameter used to be coalesced,
-- so passing null meant "leave unchanged" and a par could never be un-set —
-- the edit sheet reported "Updated" and changed nothing (20260727182834).
-- Assert against the id we actually acted on, NOT a display_name lookup:
-- create_inventory_item merges into the existing active row for the same
-- canonical + room (migration 0099), so a fresh name may never hit the table
-- and a "column is null" assertion would pass vacuously on the missing row.
create temp table clear_probe(item uuid) on commit drop;
do $$
declare v_item uuid; v_cat uuid;
begin
  v_cat := (select id from canonical_items where canonical_name = 'Gauze' limit 1);
  v_item := create_inventory_item(v_cat, 'Clearable', 0, 'manual', null);
  perform update_inventory_metadata(v_item, null, null, null, 9, null, 'Uline', 'Kimberly');
  perform update_inventory_metadata(v_item, p_clear => ARRAY['primary_vendor']);
  insert into clear_probe values (v_item);
end $$;
select is(
  (select brand from inventory_items where id = (select item from clear_probe)),
  'Kimberly',
  'p_clear leaves columns it was not given alone'
);
select is(
  (select primary_vendor from inventory_items where id = (select item from clear_probe)),
  null::text,
  'p_clear blanks the named column'
);

select * from finish();
rollback;
