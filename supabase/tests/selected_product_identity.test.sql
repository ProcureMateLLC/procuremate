begin;
\ir setup.sql
select no_plan();
create temp table selection_orgs as select 'a' name,* from test_make_org('selection-a') union all select 'b',* from test_make_org('selection-b');
create temp table selection_values(name text primary key,value jsonb);
grant select on selection_orgs to authenticated;
grant all on selection_values to authenticated;
insert into public.vendors(organization_id,name) select org_id,'Target' from selection_orgs;
insert into public.retailer_connections(organization_id,provider,retailer,external_ref) select org_id,'zinc','target','synthetic-no-provider-call' from selection_orgs;
create function pg_temp.selection() returns jsonb language sql as $$select jsonb_build_object(
  'version','selected-listing-v1','title','Acme USB-C cable blue 2m pack of 12','brand','Acme','unit','each','packSize',12,
  'productUrl','https://www.target.com/p/blue-cable/-/A-12345678','packPrice',24,'shipping',null,
  'targetItemId',null,'confirmExisting',false,'vendorId',(select id from public.vendors where organization_id=(select org_id from selection_orgs where name='a'))
)$$;
create function pg_temp.item(p_name text) returns uuid language sql as $$select (value->>'id')::uuid from selection_values where name=p_name$$;
select ok(not has_function_privilege('service_role','public.select_inventory_listing_v1(jsonb)','execute'),'worker cannot impersonate listing confirmation');
select ok(not has_function_privilege('anon','public.select_inventory_listing_v1(jsonb)','execute'),'anonymous selection denied');
select ok(not has_table_privilege('authenticated','public.item_identifiers','insert'),'no direct identifier insertion');
select test_set_auth_uid((select user_id from selection_orgs where name='a'));
select throws_ok($$select public.select_inventory_listing_v1(pg_temp.selection()||'{"packSize":null}')$$,'22023','invalid: Confirm exact product and units per listing','unknown pack is never one');
select throws_ok($$select public.select_inventory_listing_v1(pg_temp.selection()||'{"quantity_on_hand":24}')$$,'22023','invalid: Confirm exact product and units per listing','selection cannot request stock');
savepoint before_selection_commit;
select lives_ok($$select public.select_inventory_listing_v1(pg_temp.selection())$$,'selection executes before simulated transaction loss');
rollback to savepoint before_selection_commit;
select is((select count(*) from public.inventory_items),0::bigint,'crash before commit leaves no stock row');
select is((select count(*) from public.item_identifiers where selected_listing is not null),0::bigint,'crash before commit leaves no identity receipt');
insert into selection_values values('blue',public.select_inventory_listing_v1(pg_temp.selection()));
select is(public.select_inventory_listing_v1(pg_temp.selection()),(select value from selection_values where name='blue'),'lost response replays same item');
insert into selection_values values('red',public.select_inventory_listing_v1(pg_temp.selection()||'{"title":"Acme USB-C cable red 3m pack of 12","productUrl":"https://www.target.com/p/red-cable/-/A-12345679"}'));
select isnt(pg_temp.item('blue'),pg_temp.item('red'),'generic search cannot collapse cable variants');
select isnt((select canonical_item_id from public.inventory_items where id=pg_temp.item('blue')),(select canonical_item_id from public.inventory_items where id=pg_temp.item('red')),'stock identities remain separate');
select is((select count(*) from public.inventory_items where organization_id=(select org_id from selection_orgs where name='a')),2::bigint,'retry did not duplicate inventory rows');
select is((select sum(quantity_on_hand)::integer from public.inventory_items),0,'selecting either quote adds no stock');
select is((select count(*) from public.inventory_changes),0::bigint,'no stock transaction from selection');
select is((select count(*) from public.vendor_prices),0::bigint,'unknown shipping is not written as zero');
select is((select selected_listing->'identity'->>'brand' from public.item_identifiers where canonical_item_id=(select canonical_item_id from public.inventory_items where id=pg_temp.item('blue'))),'Acme','brand retained in private identity');
select throws_ok($$select public.select_inventory_listing_v1(pg_temp.selection()||'{"packSize":1}')$$,'23505','conflict: Listing identity or counting units changed; review the exact variant','same URL cannot silently change conversion');
select throws_ok($$select public.select_inventory_listing_v1(pg_temp.selection()||jsonb_build_object('targetItemId',pg_temp.item('red'),'confirmExisting',true))$$,'23505','conflict: Existing product or counting unit does not match','known wrong variant cannot be remapped');
select throws_ok($$select public.select_inventory_listing_v1(pg_temp.selection()||jsonb_build_object('targetItemId',pg_temp.item('blue')))$$,'22023','invalid: Confirm exact product and units per listing','existing identity requires explicit confirmation');
reset role;
update public.inventory_items set display_name='Front desk blue cables' where id=pg_temp.item('blue');
select test_set_auth_uid((select user_id from selection_orgs where name='a'));
select is(public.select_inventory_listing_v1(pg_temp.selection()||jsonb_build_object('targetItemId',pg_temp.item('blue'),'confirmExisting',true))->>'display_name','Front desk blue cables','corrected customer label survives reselection');
insert into selection_values select 'order',to_jsonb(r) from public.retailer_order_prepare(
  (select id from public.retailer_connections),'selection-cart','{}',4800,
  jsonb_build_array(jsonb_build_object('inventoryItemId',pg_temp.item('blue'),'vendorId',pg_temp.selection()->>'vendorId',
    'productUrl',pg_temp.selection()->>'productUrl','quantity',2,'packSize',12,'unitPriceCents',2400))) r;
select is((select selected_product->>'displayName' from public.retailer_order_lines),'Front desk blue cables','checkout snapshots the confirmed label');
select is((select quantity*pack_size from public.retailer_order_lines),24,'two 12-packs preserve 24 base units');
select throws_ok($$select public.retailer_order_prepare((select id from public.retailer_connections),'wrong-pack','{}',4800,
 jsonb_build_array(jsonb_build_object('inventoryItemId',pg_temp.item('blue'),'vendorId',pg_temp.selection()->>'vendorId','productUrl',pg_temp.selection()->>'productUrl','quantity',2,'unitPriceCents',2400)))$$,
 '23505','conflict: Ordered pack does not match the confirmed listing','legacy missing-pack default cannot bypass selected conversion');
reset role;
update public.inventory_items set unit='box' where id=pg_temp.item('blue');
select test_set_auth_uid((select user_id from selection_orgs where name='a'));
select throws_ok($$select public.select_inventory_listing_v1(pg_temp.selection())$$,'23505','conflict: Existing product or counting unit does not match','replay cannot silently ignore a changed stock unit');
select throws_ok($$select public.retailer_order_prepare((select id from public.retailer_connections),'changed-unit','{}',4800,
 jsonb_build_array(jsonb_build_object('inventoryItemId',pg_temp.item('blue'),'vendorId',pg_temp.selection()->>'vendorId','productUrl',pg_temp.selection()->>'productUrl','quantity',2,'packSize',12,'unitPriceCents',2400)))$$,
 '23505','conflict: Stock counting unit changed; confirm the conversion before ordering','final order boundary rechecks current stock units');
reset role;
update public.inventory_items set unit='each' where id=pg_temp.item('blue');
-- Only a local database fixture simulates provider acceptance. No provider HTTP.
update public.retailer_orders set provider_order_id='synthetic-selection-order',status='placed' where idempotency_key='selection-cart';
select is((select expected_qty from public.recommendations where inventory_item_id=pg_temp.item('blue')),24,'existing purchase lifecycle expects 24');
select is((select quantity_on_hand::integer from public.inventory_items where id=pg_temp.item('blue')),0,'order acceptance is not stock receipt');
select is((select selected_product->>'title' from public.recommendations where inventory_item_id=pg_temp.item('blue')),'Acme USB-C cable blue 2m pack of 12','history and receipt retain exact ordered variant');
update public.inventory_items set display_name='Renamed after order' where id=pg_temp.item('blue');
select is((select selected_product->>'displayName' from public.recommendations),'Front desk blue cables','historical identity survives later rename');
update public.recommendations set status='awaiting_receipt' where inventory_item_id=pg_temp.item('blue');
select test_set_auth_uid((select user_id from selection_orgs where name='a'));
select lives_ok($$select public.receive_matched_delivery((select id from public.recommendations),12,pg_temp.item('blue'),null,null,null,false,'{"kind":"user_confirmed","ref_id":null}',null,24,'short')$$,'human partial receiving uses the actual protected writer');
select is((select quantity_on_hand::integer from public.inventory_items where id=pg_temp.item('blue')),12,'only 12 physically received units added');
select throws_ok($$select public.receive_matched_delivery((select id from public.recommendations),12,pg_temp.item('blue'),null,null,null,false,'{"kind":"user_confirmed","ref_id":null}',null,24,'short')$$,
 'P0001','conflict: selected delivery is no longer awaiting receipt','terminal receipt replay is refused');
select is((select quantity_on_hand::integer from public.inventory_items where id=pg_temp.item('blue')),12,'receipt replay cannot duplicate stock');
reset role;
select test_set_auth_uid((select user_id from selection_orgs where name='b'));
select is((select count(*) from public.item_identifiers where selected_listing is not null),0::bigint,'private selection is not visible cross-tenant');
select throws_ok($$select public.select_inventory_listing_v1(pg_temp.selection())$$,'42501','forbidden: Listing vendor unavailable','foreign vendor rejected inside transaction');
reset role;
update public.users set role='staff' where id=(select user_id from selection_orgs where name='a');
select test_set_auth_uid((select user_id from selection_orgs where name='a'));
select throws_ok($$select public.select_inventory_listing_v1(pg_temp.selection())$$,'42501','forbidden: Listing selection permission required','staff cannot select through direct RPC');
reset role;
select * from finish();
rollback;
