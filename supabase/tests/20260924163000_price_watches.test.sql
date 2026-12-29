\i supabase/tests/setup.sql
begin;
select plan(33);

do $$
declare
  v_org uuid;
  v_owner uuid;
  v_other_org uuid;
  v_other_owner uuid;
  v_manager uuid := gen_random_uuid();
  v_staff uuid := gen_random_uuid();
  v_catalog uuid;
  v_i1 uuid := gen_random_uuid();
  v_i2 uuid := gen_random_uuid();
  v_i3 uuid := gen_random_uuid();
  v_removed uuid := gen_random_uuid();
  v_other_item uuid := gen_random_uuid();
  v_va1 uuid;
  v_va2 uuid;
  v_vb uuid;
begin
  select org_id, user_id into v_org, v_owner from test_make_org('WatchA');
  select org_id, user_id into v_other_org, v_other_owner from test_make_org('WatchB');
  insert into auth.users(id, email) values
    (v_manager, 'watch-manager@example.test'),
    (v_staff, 'watch-staff@example.test');
  insert into public.users(id, organization_id, email, role) values
    (v_manager, v_org, 'watch-manager@example.test', 'manager'),
    (v_staff, v_org, 'watch-staff@example.test', 'staff');

  insert into public.canonical_items (canonical_name, vertical, category)
    values ('Watch gloves', 'other', 'consumable') returning id into v_catalog;
  insert into public.inventory_items (id, organization_id, canonical_item_id, display_name, quantity_on_hand, removed_at)
  values
    (v_i1, v_org, v_catalog, 'Gloves', 10, null),
    (v_i2, v_org, v_catalog, 'Gloves', 4, null),
    (v_i3, v_org, null, 'Loose wipes', 3, null),
    (v_removed, v_org, v_catalog, 'Gloves', 0, now()),
    (v_other_item, v_other_org, v_catalog, 'Gloves', 7, null);
  insert into public.vendors (organization_id, name) values (v_org, 'Store One') returning id into v_va1;
  insert into public.vendors (organization_id, name) values (v_org, 'Store Two') returning id into v_va2;
  insert into public.vendors (organization_id, name) values (v_other_org, 'Other store') returning id into v_vb;

  perform set_config('test.watch.org', v_org::text, true);
  perform set_config('test.watch.owner', v_owner::text, true);
  perform set_config('test.watch.other_owner', v_other_owner::text, true);
  perform set_config('test.watch.manager', v_manager::text, true);
  perform set_config('test.watch.staff', v_staff::text, true);
  perform set_config('test.watch.catalog', v_catalog::text, true);
  perform set_config('test.watch.i1', v_i1::text, true);
  perform set_config('test.watch.i2', v_i2::text, true);
  perform set_config('test.watch.i3', v_i3::text, true);
  perform set_config('test.watch.removed', v_removed::text, true);
  perform set_config('test.watch.other_item', v_other_item::text, true);
  perform set_config('test.watch.va1', v_va1::text, true);
  perform set_config('test.watch.va2', v_va2::text, true);
  perform set_config('test.watch.vb', v_vb::text, true);
end $$;

-- --- Privileges ---------------------------------------------------------------
select ok((select relrowsecurity from pg_class where oid = 'public.price_watches'::regclass),
  'price_watches has row level security enabled');
select ok(not has_table_privilege('anon', 'public.price_watches', 'select'),
  'Anonymous callers cannot read watched stores');
select ok(has_table_privilege('authenticated', 'public.price_watches', 'select'),
  'Signed-in members can read their workspace''s watched stores');
select ok(not has_table_privilege('authenticated', 'public.price_watches', 'insert'),
  'Signed-in members cannot insert watches directly');
select ok(not has_table_privilege('authenticated', 'public.price_watches', 'update'),
  'Signed-in members cannot update watches directly');
select ok(not has_table_privilege('authenticated', 'public.price_watches', 'delete'),
  'Signed-in members cannot delete watches directly');
select ok(not has_table_privilege('authenticated', 'public.price_watches', 'truncate'),
  'Signed-in members cannot truncate watches (TRUNCATE bypasses RLS)');
select ok(has_function_privilege('authenticated', 'public.set_price_watches(uuid, uuid[])', 'execute'),
  'Signed-in members can reach the guarded watch writer');
select ok(not has_function_privilege('anon', 'public.set_price_watches(uuid, uuid[])', 'execute'),
  'Anonymous callers cannot execute the watch writer');
select ok(not has_function_privilege('service_role', 'public.set_price_watches(uuid, uuid[])', 'execute'),
  'The person-facing watch writer is not exposed to the service role');

-- --- An owner saves, and a retry changes nothing -------------------------------
select test_set_auth_uid(current_setting('test.watch.owner')::uuid);
select is(
  public.set_price_watches(current_setting('test.watch.i1')::uuid,
    array[current_setting('test.watch.va1')::uuid, current_setting('test.watch.va2')::uuid]),
  (select array_agg(v order by v) from unnest(array[
    current_setting('test.watch.va1')::uuid, current_setting('test.watch.va2')::uuid]) v),
  'An owner watches two stores for a product and gets both back');
select is(
  (select count(*)::int from public.price_watches
    where canonical_item_id = current_setting('test.watch.catalog')::uuid
      and inventory_item_id is null and watching),
  2, 'A catalogued product is watched once for every room, keyed on its catalog id');

do $$ begin
  perform set_config('test.watch.ids_before', (
    select array_agg(id order by id)::text from public.price_watches
     where canonical_item_id = current_setting('test.watch.catalog')::uuid), true);
  perform public.set_price_watches(current_setting('test.watch.i1')::uuid,
    array[current_setting('test.watch.va1')::uuid, current_setting('test.watch.va2')::uuid]);
end $$;
select is(
  (select array_agg(id order by id)::text from public.price_watches
    where canonical_item_id = current_setting('test.watch.catalog')::uuid),
  current_setting('test.watch.ids_before'),
  'Saving the same set again is a no-op (a retried save cannot duplicate or flip anything)');

select is(
  public.set_price_watches(current_setting('test.watch.i2')::uuid,
    array[current_setting('test.watch.va2')::uuid]),
  array[current_setting('test.watch.va2')::uuid],
  'Saving from a sibling room replaces the product''s watched set');
select ok(
  (select not watching from public.price_watches
    where canonical_item_id = current_setting('test.watch.catalog')::uuid
      and vendor_id = current_setting('test.watch.va1')::uuid),
  'A store left out of the new set is switched off, not deleted');
select is(
  (select count(*)::int from public.price_watches
    where canonical_item_id = current_setting('test.watch.catalog')::uuid),
  2, 'Switching a store off keeps its row and its check history');

select is(
  public.set_price_watches(current_setting('test.watch.i3')::uuid,
    array[current_setting('test.watch.va1')::uuid]),
  array[current_setting('test.watch.va1')::uuid],
  'An uncatalogued product can be watched');
select ok(
  (select inventory_item_id = current_setting('test.watch.i3')::uuid and canonical_item_id is null
     from public.price_watches where inventory_item_id = current_setting('test.watch.i3')::uuid),
  'An uncatalogued product is keyed on its stock row');

select is(
  public.set_price_watches(current_setting('test.watch.i1')::uuid, '{}'::uuid[]),
  '{}'::uuid[], 'An empty set stops watching the product');
select is(
  (select count(*)::int from public.price_watches
    where canonical_item_id = current_setting('test.watch.catalog')::uuid and watching),
  0, 'Every store for the product is switched off');

-- --- Who may choose ------------------------------------------------------------
select test_set_auth_uid(current_setting('test.watch.manager')::uuid);
select lives_ok(format('select public.set_price_watches(%L::uuid, array[%L::uuid])',
    current_setting('test.watch.i1'), current_setting('test.watch.va1')),
  'A manager can choose watched stores');

select test_set_auth_uid(current_setting('test.watch.staff')::uuid);
select throws_ok(format('select public.set_price_watches(%L::uuid, array[%L::uuid])',
    current_setting('test.watch.i1'), current_setting('test.watch.va1')),
  'P0001', 'forbidden: only an owner or manager can choose which stores to watch',
  'Staff cannot choose watched stores');

-- --- Bad targets ---------------------------------------------------------------
select test_set_auth_uid(current_setting('test.watch.owner')::uuid);
select throws_ok(format('select public.set_price_watches(%L::uuid, array[%L::uuid])',
    current_setting('test.watch.other_item'), current_setting('test.watch.va1')),
  'P0001', 'not found: item', 'Another workspace''s item is not found');
select throws_ok(format('select public.set_price_watches(%L::uuid, array[%L::uuid])',
    current_setting('test.watch.removed'), current_setting('test.watch.va1')),
  'P0001', 'not found: item', 'A removed item cannot be watched');
select throws_ok(format('select public.set_price_watches(%L::uuid, array[%L::uuid])',
    current_setting('test.watch.i1'), current_setting('test.watch.vb')),
  'P0001', 'invalid: that store is not in your organization',
  'Another workspace''s store cannot be watched');
select throws_ok(format('select public.set_price_watches(%L::uuid, null)', current_setting('test.watch.i1')),
  'P0001', 'invalid: provide the stores to watch', 'A null set is refused');
select throws_ok(format(
    'select public.set_price_watches(%L::uuid, array(select gen_random_uuid() from generate_series(1, 21)))',
    current_setting('test.watch.i1')),
  'P0001', 'invalid: watch at most 20 stores for one product', 'At most 20 stores per product');

-- --- Tenant isolation and direct writes ------------------------------------------
select ok((select count(*) from public.price_watches) > 0,
  'An owner sees their own workspace''s watches');
select test_set_auth_uid(current_setting('test.watch.other_owner')::uuid);
select is((select count(*)::int from public.price_watches), 0,
  'Another workspace sees none of them');
select throws_ok(format(
    'insert into public.price_watches (organization_id, inventory_item_id, vendor_id) values (%L, %L, %L)',
    current_setting('test.watch.org'), current_setting('test.watch.i3'), current_setting('test.watch.va2')),
  '42501', null, 'A signed-in member cannot insert a watch directly');

-- --- Check constraints (as the table owner) --------------------------------------
reset role;
select throws_ok(format(
    'insert into public.price_watches (organization_id, canonical_item_id, inventory_item_id, vendor_id) values (%L, %L, %L, %L)',
    current_setting('test.watch.org'), current_setting('test.watch.catalog'),
    current_setting('test.watch.i3'), current_setting('test.watch.va2')),
  '23514', null, 'A watch cannot key on both a catalog id and a stock row');
select throws_ok(format(
    'insert into public.price_watches (organization_id, vendor_id) values (%L, %L)',
    current_setting('test.watch.org'), current_setting('test.watch.va2')),
  '23514', null, 'A watch must key on a catalog id or a stock row');
select throws_ok(format(
    'insert into public.price_watches (organization_id, inventory_item_id, vendor_id, last_failure_reason) values (%L, %L, %L, %L)',
    current_setting('test.watch.org'), current_setting('test.watch.i2'),
    current_setting('test.watch.va2'), 'bogus'),
  '23514', null, 'Only the known failure reasons are recorded');

select * from finish();
rollback;
