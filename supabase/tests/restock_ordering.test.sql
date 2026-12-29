\i supabase/tests/setup.sql
begin;
select no_plan();

create temp table restock_fixture as select a.org_id, a.user_id, b.org_id as other_org, b.user_id as other_user,
  gen_random_uuid() as item, gen_random_uuid() as other_item, gen_random_uuid() as vendor,
  gen_random_uuid() as other_vendor, gen_random_uuid() as rec, gen_random_uuid() as connection,
  gen_random_uuid() as item_without_rec
from test_make_org('Restock A') a cross join test_make_org('Restock B') b;
grant select on restock_fixture to authenticated;
insert into vendors (id, organization_id, name, verify_before_ordering)
select vendor, org_id, 'Target', false from restock_fixture union all
select other_vendor, other_org, 'Other store', false from restock_fixture;
insert into inventory_items (id, organization_id, display_name, quantity_on_hand)
select item, org_id, 'Wipes', 2 from restock_fixture union all
select item_without_rec, org_id, 'Soap', 3 from restock_fixture union all
select other_item, other_org, 'Private item', 4 from restock_fixture;
insert into recommendations (id, organization_id, inventory_item_id, suggested_vendor_id,
  suggested_unit_price, suggested_landed_cost, kind, why)
select rec, org_id, item, vendor, 1, 1, 'exact_match', 'Restock fixture' from restock_fixture;
insert into retailer_connections (id, organization_id, provider, retailer, external_ref)
select connection, org_id, 'zinc', 'target', 'test-account' from restock_fixture;

create temp table restock_lines as select jsonb_build_array(
  jsonb_build_object('recommendationId', rec, 'inventoryItemId', item, 'vendorId', vendor,
    'productUrl', 'https://www.target.com/p/wipes/-/A-12345678', 'quantity', 2, 'packSize', 12, 'unitPriceCents', 1000),
  jsonb_build_object('inventoryItemId', item_without_rec, 'vendorId', vendor,
    'productUrl', 'https://www.target.com/p/soap/-/A-12345679', 'quantity', 3, 'packSize', 5, 'unitPriceCents', 500)
) as lines from restock_fixture;
grant select on restock_lines to authenticated;

select ok(not has_function_privilege('anon', 'retailer_order_prepare(uuid,text,jsonb,integer,jsonb)', 'execute'), 'anon cannot prepare orders');
select ok(not has_function_privilege('service_role', 'retailer_order_prepare(uuid,text,jsonb,integer,jsonb)', 'execute'), 'preparation requires user context');
select ok(not has_table_privilege('authenticated', 'retailer_orders', 'truncate'), 'authenticated cannot truncate orders');
select ok(not has_table_privilege('anon', 'retailer_order_lines', 'insert'), 'anon cannot write lines');
select ok(not has_table_privilege('authenticated', 'zinc_events', 'select'), 'webhook ledger is server-only');
select hasnt_column('public', 'retailer_connections', 'credentials_cipher', 'unused token storage removed');
select hasnt_column('public', 'retailer_order_lines', 'status', 'unused line status removed');

select test_set_auth_uid(user_id) from restock_fixture;
select lives_ok($$select retailer_order_prepare(connection, 'cart-1', '{}'::jsonb, 4000, lines)
  from restock_fixture cross join restock_lines$$, 'manager saves complete cart');
select is((select count(*) from retailer_orders), 1::bigint, 'one header saved');
select is((select count(*) from retailer_order_lines), 2::bigint, 'both lines saved');
select is((select status::text from recommendations where why = 'Restock fixture'), 'active', 'preparation does not claim purchase');
select lives_ok($$select retailer_order_prepare(connection, 'cart-1', '{}'::jsonb, 4000, lines)
  from restock_fixture cross join restock_lines$$, 'same cart is idempotent');
select is((select count(*) from retailer_order_lines), 2::bigint, 'retry does not duplicate lines');

select throws_ok($$select retailer_order_prepare(connection, 'bad-item', '{}'::jsonb, 4000,
  jsonb_set(lines, '{1,inventoryItemId}', to_jsonb(other_item))) from restock_fixture cross join restock_lines$$,
  'P0001', 'invalid: inventory item', 'cross-tenant line rejected');
select is((select count(*) from retailer_orders), 1::bigint, 'invalid second line rolls back its header and first line');
select throws_ok($$select retailer_order_prepare(connection, 'bad-vendor', '{}'::jsonb, 4000,
  jsonb_set(lines, '{0,vendorId}', to_jsonb(other_vendor))) from restock_fixture cross join restock_lines$$,
  'P0001', 'invalid: vendor', 'cross-tenant seller rejected');
select throws_ok($$select retailer_order_prepare(connection, 'bad-rec', '{}'::jsonb, 4000,
  jsonb_set(lines, '{0,inventoryItemId}', to_jsonb(item_without_rec))) from restock_fixture cross join restock_lines$$,
  'P0001', 'invalid: recommendation', 'recommendation must match its inventory item');

reset role;
update retailer_orders set provider_order_id = 'test-provider-order', status = 'pending' where idempotency_key = 'cart-1';
select is((select expected_qty from recommendations where why = 'Restock fixture'), 24, 'two twelve-packs expect 24 units');
select is((select status::text from recommendations where why = 'Restock fixture'), 'purchased', 'active recommendation advances on acceptance');
select is((select expected_qty from recommendations where why = 'Purchased through Restock'), 15, 'item without recommendation enters receiving lifecycle');
select is((select count(*) from retailer_order_lines where recommendation_id is not null), 2::bigint, 'all purchased lines have lifecycle links');
select is((select quantity_on_hand::integer from inventory_items where id = (select item from restock_fixture)), 2, 'provider acceptance does not change stock');
update retailer_orders set status = 'placed' where idempotency_key = 'cart-1';
select is((select count(*) from recommendations), 2::bigint, 'provider replay creates no duplicate recommendations');
update recommendations set status = 'received' where why = 'Restock fixture';
update retailer_orders set status = 'placed' where idempotency_key = 'cart-1';
select is((select status::text from recommendations where why = 'Restock fixture'), 'received', 'late webhook cannot regress received stock');
select is((select pack_size from retailer_order_lines where line_position = 1), 5, 'line positions preserve provider product order');

select test_set_auth_uid(other_user) from restock_fixture;
select is((select count(*) from retailer_orders), 0::bigint, 'other tenant cannot read order');
select is((select count(*) from retailer_order_lines), 0::bigint, 'other tenant cannot read nested lines');
select is((select count(*) from retailer_connections), 0::bigint, 'other tenant cannot read account handles');
select throws_ok($$select retailer_order_prepare(connection, 'cross-account', '{}'::jsonb, 4000, lines)
  from restock_fixture cross join restock_lines$$, 'P0001', 'invalid: connection', 'other tenant cannot use connection');
reset role;
update users set role = 'staff' where id = (select user_id from restock_fixture);
select test_set_auth_uid(user_id) from restock_fixture;
select throws_ok($$select retailer_order_prepare(connection, 'staff-order', '{}'::jsonb, 4000, lines)
  from restock_fixture cross join restock_lines$$, '42501', 'forbidden: capability', 'staff cannot prepare a purchase');
reset role;

select * from finish();
rollback;
