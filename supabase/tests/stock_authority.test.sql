begin;
\ir setup.sql
select no_plan();
create temp table stock_orgs as select 'a' name,* from test_make_org('stock-a') union all select 'b',* from test_make_org('stock-b') union all select 'staff',* from test_make_org('stock-staff');
update public.users set role='staff',organization_id=(select org_id from stock_orgs where name='a') where id=(select user_id from stock_orgs where name='staff');
create temp table stock_values(name text primary key,value jsonb);
grant all on stock_values to authenticated,service_role;
grant select on stock_orgs to authenticated,service_role;
with x as (
 insert into public.canonical_items(canonical_name,vertical,category) values('Authority bottles','other','other') returning id
) insert into stock_values select 'product',to_jsonb(id) from x;
with x as (
 insert into public.inventory_items(organization_id,canonical_item_id,display_name,unit,quantity_on_hand,room_id)
 select org_id,(select (value#>>'{}')::uuid from stock_values where name='product'),'Bottles','bottle',30,public.ensure_unassigned_room(org_id) from stock_orgs where name='a' returning id
) insert into stock_values select 'item',to_jsonb(id) from x;
create function pg_temp.v(n text) returns uuid language sql as $$ select (value#>>'{}')::uuid from stock_values where name=n $$;
create function pg_temp.token() returns uuid language sql as $$select (value->>'token')::uuid from stock_values where name='lease'$$;
create function pg_temp.service() returns void language plpgsql as $$begin
 perform set_config('request.jwt.claim.sub','',true); perform set_config('request.jwt.claims','{"role":"service_role"}',true); execute 'set local role service_role';
end $$;
create function pg_temp.command(action text,quantity text default '30',asof text default '2026-10-20T00:00:00Z') returns jsonb language sql as $$
 select jsonb_build_object('requestId',gen_random_uuid(),'connectionId',pg_temp.v('connection'),'itemId',pg_temp.v('item'),'mode','movement_derived','action',action,
 'quantity',quantity,'asOf',asof,'watermark','verified-source-cutoff','evidence','Human full-pool count verified in disposable fixture')
$$;
create function pg_temp.snapshot(obj text,quantity text,revision text default '1',kind text default 'sale',at_time text default '2026-10-21T00:00:00Z') returns jsonb language sql as $$
 select jsonb_build_object('version','pos-shadow-v1','objectId',obj,'kind',kind,'state','active','revision',jsonb_build_object('id',revision,'sequence',revision),
 'occurredAt',at_time,'businessDate','2026-10-21','transformVersion','local-fixture-v1','amount',null,
 'eligibility',jsonb_build_object('ownAnalytics',true,'ownPersonalization',false,'crossOrg',false,'modelTraining',false),
 'lines',jsonb_build_array(jsonb_build_object('id','line1','catalogItemId','bottles','variantKey','500ml','label','500ml bottles','quantity',quantity,'unit','bottle','unsupported',null,'mapping',null,'authority',null)))
$$;
create function pg_temp.process(s jsonb) returns jsonb language plpgsql as $$
declare accepted jsonb; claimed jsonb; id uuid;
begin
 accepted:=public.source_accept_page_v1(pg_temp.v('connection'),pg_temp.token(),
   (select (value#>>'{}')::bigint from stock_values where name='checkpoint'),'{}',jsonb_build_array(jsonb_build_object(
   'objectId',(s->>'kind')||':'||(s->>'objectId'),'revision',s->'revision'->>'id','deliveryId',gen_random_uuid(),
   'effectiveAt',s->>'occurredAt','payload',s)));
 update stock_values set value=accepted->'checkpointVersion' where name='checkpoint';
 id:=(accepted->'intakeIds'->>0)::uuid;
 claimed:=public.source_claim_v1(pg_temp.v('connection'),pg_temp.token());
 insert into stock_values values('last',to_jsonb(id)) on conflict(name) do update set value=excluded.value;
 return public.commit_pos_source_v1(pg_temp.v('connection'),pg_temp.token(),id);
end $$;
select ok(not has_table_privilege('service_role','stock_authority.write_permits','insert'),'worker cannot mint final write authority');
select ok(not has_function_privilege('service_role','public.control_stock_authority_v1(jsonb)','execute'),'worker cannot activate stock');
select ok(not has_function_privilege('authenticated','public.commit_pos_source_v1(uuid,uuid,uuid)','execute'),'user cannot impersonate intake worker');
select ok(not has_function_privilege('service_role','public.record_pos_shadow_v1(uuid,text,uuid,uuid,jsonb)','execute'),'unbound legacy source RPC is denied');
select test_set_auth_uid((select user_id from stock_orgs where name='a'));
insert into stock_values values('connection',to_jsonb(public.source_connection_create_v1('{"provider":"clover","purpose":"pos","accountKey":"synthetic-merchant-only","consent":{"version":"source-rights-v1","selected":true},"ownAnalytics":true,"ownPersonalization":false}')));
select lives_ok($$select public.set_pos_product_mapping_v1(jsonb_build_object('connectionId',pg_temp.v('connection'),'itemId',pg_temp.v('item'),'catalogId','bottles','variantKey','500ml','fromUnit','bottle','numerator','1','denominator','1','evidence','Verified exact 500ml bottle and one-to-one units'))$$,'human verifies exact stock mapping');
select lives_ok($$select public.control_stock_authority_v1(pg_temp.command('shadow'))$$,'authority defaults to no-write shadow');
select throws_ok($$select public.control_stock_authority_v1(pg_temp.command('activate'))$$,'42501','forbidden: Active authorized connection required','pending provider connection cannot activate');
reset role;
-- LOCAL fixture only: stand in for a separately approved provider grant, never a real account.
update public.source_connections set status='active' where id=pg_temp.v('connection');
select pg_temp.service();
insert into stock_values values('lease',public.source_worker_lease_v1(pg_temp.v('connection'),'clover')),('checkpoint','0');
select lives_ok($$select pg_temp.process(pg_temp.snapshot('shadow-sale','25'))$$,'actual durable intake accepts shadow observation');
reset role;
select is((select quantity_on_hand from public.inventory_items where id=pg_temp.v('item')),30,'shadow leaves stock untouched');
select test_set_auth_uid((select user_id from stock_orgs where name='a'));
insert into stock_values values('activation',pg_temp.command('activate'));
select lives_ok($$select public.control_stock_authority_v1((select value from stock_values where name='activation'))$$,'explicit verified count activates this pool locally');
select is(public.control_stock_authority_v1((select value from stock_values where name='activation')),public.control_stock_authority_v1((select value from stock_values where name='activation')),'activation retry returns original receipt');
reset role;
select pg_temp.service();
savepoint before_effect;
select lives_ok($$select pg_temp.process(pg_temp.snapshot('sale25','25'))$$,'sale can commit atomically');
rollback to savepoint before_effect;
reset role;
select is((select quantity_on_hand from public.inventory_items where id=pg_temp.v('item')),30,'crash before commit rolls back stock and source receipt');
select pg_temp.service();
insert into stock_values values('saleReceipt',pg_temp.process(pg_temp.snapshot('sale25','25')));
select is(public.commit_pos_source_v1(pg_temp.v('connection'),pg_temp.token(),pg_temp.v('last')),(select value from stock_values where name='saleReceipt'),'lost response retry returns committed receipt');
select lives_ok($$select pg_temp.process(pg_temp.snapshot('sale25','25'))$$,'poll delivery converges on same source object revision');
reset role;
select is((select quantity_on_hand from public.inventory_items where id=pg_temp.v('item')),5,'30 minus 25 unique sales is 5 across replay and poll');
select is((select count(*) from public.inventory_changes where inventory_item_id=pg_temp.v('item')),1::bigint,'one physical effect in existing stock ledger');
select test_set_auth_uid((select user_id from stock_orgs where name='a'));
select throws_ok($$select public.apply_inventory_change_v2(pg_temp.v('item'),-25,'camera','{"kind":"user_confirmed"}')$$,'23505','conflict: This count is source-controlled; use Stock reconciliation','human approval cannot deduct the same POS sale');
select throws_ok($$select public.apply_inventory_change_v2(pg_temp.v('item'),-2,'manual','{"kind":"user_confirmed"}')$$,'23505','conflict: This count is source-controlled; use Stock reconciliation','generic proof cannot impersonate distinct removal');
select lives_ok($$select public.commit_scan_count((select room_id from public.inventory_items where id=pg_temp.v('item')),'same-photo',jsonb_build_array(jsonb_build_object('inventory_item_id',pg_temp.v('item'),'counted_quantity',5)))$$,'photo showing five leaves five');
select throws_ok($$select public.commit_scan_count((select room_id from public.inventory_items where id=pg_temp.v('item')),'ambiguous-photo',jsonb_build_array(jsonb_build_object('inventory_item_id',pg_temp.v('item'),'counted_quantity',3)))$$,'23505','conflict: This count is source-controlled; use Stock reconciliation','photo difference needs cutoff reconciliation, not an extra delta');
select lives_ok($$select public.control_stock_authority_v1(pg_temp.command('non_sale','2','2026-10-22T00:00:00Z')||'{"kind":"waste","independentRemoval":true,"evidence":"Two bottles broken separately from sales; operator witnessed"}')$$,'distinct explicitly confirmed non-sale removal applies');
select is((select quantity_on_hand from public.inventory_items where id=pg_temp.v('item')),3,'distinct removal of two leaves three');
reset role;
select pg_temp.service();
select lives_ok($$select pg_temp.process(pg_temp.snapshot('refund','25','1','financial_refund'))$$,'refund retained separately');
select lives_ok($$select pg_temp.process(pg_temp.snapshot('old-sale','100','1','sale','2026-10-19T00:00:00Z'))$$,'late pre-anchor history retained without effect');
reset role;
select is((select quantity_on_hand from public.inventory_items where id=pg_temp.v('item')),3,'refund and pre-anchor history never increase or deduct stock');
select throws_ok($$update public.inventory_items set quantity_on_hand=99 where id=pg_temp.v('item')$$,'23505','conflict: This count is source-controlled; use Stock reconciliation','even a privileged direct quantity write needs the protected boundary');
select test_set_auth_uid((select user_id from stock_orgs where name='b'));
select throws_ok($$select public.control_stock_authority_v1(pg_temp.command('pause'))$$,'42501','forbidden: Source unavailable','cross-tenant control denied');
select is((select count(*) from public.stock_authorities),0::bigint,'stock authority RLS is tenant scoped');
reset role;
select test_set_auth_uid((select user_id from stock_orgs where name='staff'));
select throws_ok($$select public.control_stock_authority_v1(pg_temp.command('pause'))$$,'42501','forbidden: Stock authority permission required','staff cannot activate or pause authority');
reset role;
select test_set_auth_uid((select user_id from stock_orgs where name='a'));
select lives_ok($$select public.control_stock_authority_v1(pg_temp.command('pause'))$$,'pause preserves authority/cutoff');
reset role;
select pg_temp.service();
select lives_ok($$select pg_temp.process(pg_temp.snapshot('paused-sale','1'))$$,'paused authority continues durable shadow history');
reset role;
select is((select quantity_on_hand from public.inventory_items where id=pg_temp.v('item')),3,'pause does not mutate stock');
select test_set_auth_uid((select user_id from stock_orgs where name='a'));
select lives_ok($$select public.control_stock_authority_v1(pg_temp.command('recount','3','2026-10-23T00:00:00Z'))$$,'resume requires a new complete count and watermark');
select throws_ok($$select public.control_stock_authority_v1(pg_temp.command('recount','30','2026-10-22T00:00:00Z'))$$,'23505','conflict: Count cutoff predates known stock changes; recount with a current watermark','late recount cannot overwrite newer anchor');
reset role;
insert into public.vendors(organization_id,name) select org_id,'Local receipt supplier' from stock_orgs where name='a';
insert into public.recommendations(organization_id,inventory_item_id,suggested_vendor_id,suggested_unit_price,suggested_landed_cost,kind,why,status,expected_qty)
 select o.org_id,pg_temp.v('item'),v.id,1,1,'exact_match','Synthetic actual receipt','awaiting_receipt',24 from stock_orgs o join public.vendors v on v.organization_id=o.org_id where o.name='a';
select is((select quantity_on_hand from public.inventory_items where id=pg_temp.v('item')),3,'24-unit purchasing evidence adds no stock');
select test_set_auth_uid((select user_id from stock_orgs where name='a'));
select lives_ok($$select public.receive_matched_delivery((select id from public.recommendations),12,pg_temp.v('item'),null,null,null,false,'{"kind":"user_confirmed"}',null,24,'short')$$,'existing human receipt accepts only the actual 12 units');
select is((select quantity_on_hand from public.inventory_items where id=pg_temp.v('item')),15,'partial physical receipt adds twelve');
select throws_ok($$select public.receive_matched_delivery((select id from public.recommendations),12,pg_temp.v('item'),null,null,null,false,'{"kind":"user_confirmed"}',null,24,'short')$$,'P0001','conflict: selected delivery is no longer awaiting receipt','second ingress cannot receive the same recommendation twice');
select is((select quantity_on_hand from public.inventory_items where id=pg_temp.v('item')),15,'receiving retry preserves stock');
reset role;
-- A second exact pool exercises upstream counts and reviewed conversion changes.
with product as (insert into public.canonical_items(canonical_name,vertical,category) values('Upstream bottles','other','other') returning id),
 item as (insert into public.inventory_items(organization_id,canonical_item_id,display_name,room_id,unit,quantity_on_hand)
 select org_id,product.id,'Upstream bottles',public.ensure_unassigned_room(org_id),'bottle',0 from stock_orgs cross join product where name='a' returning id)
 insert into stock_values select 'upstream',to_jsonb(id) from item;
select test_set_auth_uid((select user_id from stock_orgs where name='a'));
select public.set_pos_product_mapping_v1(jsonb_build_object('connectionId',pg_temp.v('connection'),'itemId',pg_temp.v('upstream'),'catalogId','COUNT','variantKey','500ml','fromUnit','bottle','numerator','1','denominator','1','evidence','Exact upstream count unit verified'));
select public.control_stock_authority_v1(pg_temp.command('activate')||jsonb_build_object('itemId',pg_temp.v('upstream'),'mode','upstream_count_reconciled'));
reset role;
create function pg_temp.upstream(quantity text,revision text,kind text,at_time text,unit text default 'bottle') returns jsonb language sql as $$
 select jsonb_set(jsonb_set(pg_temp.snapshot('COUNT',quantity,revision,kind,at_time),'{lines,0,catalogItemId}','"COUNT"'),'{lines,0,unit}',to_jsonb(unit))
$$;
select pg_temp.service();
select pg_temp.process(pg_temp.upstream('25','1','sale','2026-10-21T00:00:00Z'));
reset role;
select is((select quantity_on_hand from public.inventory_items where id=pg_temp.v('upstream')),30,'upstream-count authority never also deducts a sale');
select pg_temp.service();
select pg_temp.process(pg_temp.upstream('5','1','maintained_count','2026-10-21T00:00:00Z'));
select pg_temp.process(pg_temp.upstream('4','2','maintained_count','2026-10-22T00:00:00Z'));
select pg_temp.process(pg_temp.upstream('99','3','maintained_count','2026-10-20T12:00:00Z'));
reset role;
select is((select quantity_on_hand from public.inventory_items where id=pg_temp.v('upstream')),4,'new verified counts reconcile once; an older count cannot overwrite the cutoff');
select pg_temp.service();
select is(pg_temp.process(pg_temp.upstream('2','4','maintained_count','2026-10-23T00:00:00Z','box'))->>'reviewReason','mapping_or_unit_changed','unknown unit change is retained for review without stock');
reset role;
select is((select quantity_on_hand from public.inventory_items where id=pg_temp.v('upstream')),4,'unknown pack does not become one stock unit');
select test_set_auth_uid((select user_id from stock_orgs where name='a'));
select is(jsonb_array_length(public.load_stock_authority_controls_v1()->'issues'),1,'unresolved stock event has a real operator recovery surface');
select public.control_stock_authority_v1(pg_temp.command('pause')||jsonb_build_object('itemId',pg_temp.v('upstream'),'mode','upstream_count_reconciled'));
select lives_ok($$select public.set_pos_product_mapping_v1(jsonb_build_object('connectionId',pg_temp.v('connection'),'itemId',pg_temp.v('upstream'),'catalogId','COUNT','variantKey','500ml','fromUnit','box','numerator','12','denominator','1','evidence','Printed carton contains twelve bottles; confirmed while paused'))$$,'paused mapping correction is versioned');
select public.control_stock_authority_v1(pg_temp.command('recount','4','2026-10-24T00:00:00Z')||jsonb_build_object('itemId',pg_temp.v('upstream'),'mode','upstream_count_reconciled'));
select is(jsonb_array_length(public.load_stock_authority_controls_v1()->'issues'),0,'new full count resolves covered stock uncertainty without deleting original evidence');
reset role;
select is((select count(*) from public.source_intake where receipt->>'resolution'='covered_by_verified_count'),1::bigint,'count resolution preserves a durable receipt');
select pg_temp.service();
select is(pg_temp.process(pg_temp.upstream('2','5','maintained_count','2026-10-25T00:00:00Z','box'))->>'reviewReason',null,'post-recount count uses the newly verified pack conversion');
reset role;
select is((select quantity_on_hand from public.inventory_items where id=pg_temp.v('upstream')),24,'two verified 12-packs reconcile to 24 bottles');
insert into public.recommendations(organization_id,inventory_item_id,suggested_vendor_id,suggested_unit_price,suggested_landed_cost,kind,why,status,expected_qty)
 select o.org_id,pg_temp.v('upstream'),v.id,1,1,'exact_match','Upstream count may already contain receipt','awaiting_receipt',12 from stock_orgs o join public.vendors v on v.organization_id=o.org_id where o.name='a';
select test_set_auth_uid((select user_id from stock_orgs where name='a'));
select throws_ok($$select public.receive_matched_delivery((select id from public.recommendations where inventory_item_id=pg_temp.v('upstream')),12,pg_temp.v('upstream'),null,null,null,false,'{"kind":"user_confirmed"}',null,12,'match')$$,'23505','conflict: Upstream counts own this stock pool; reconcile receiving with the source count','receiving cannot add a second effect to an upstream count');
select is((select quantity_on_hand from public.inventory_items where id=pg_temp.v('upstream')),24,'ambiguous receipt leaves both count and pending receipt unchanged');
insert into stock_values values('reconciledReceipt',jsonb_build_object('requestId',gen_random_uuid(),'connectionId',pg_temp.v('connection'),
 'recommendationId',(select id from public.recommendations where inventory_item_id=pg_temp.v('upstream')),'receivedQuantity','12',
 'quantity','24','asOf','2026-10-26T00:00:00Z','watermark','count-includes-delivery','evidence','Counted all 24 bottles including twelve delivered','receiptIncludedInCount',true));
select throws_ok($$select public.reconcile_source_receipt_v1((select value from stock_values where name='reconciledReceipt')||'{"receiptIncludedInCount":false}')$$,'22023','invalid: Confirm actual received units included in the full count','count coverage requires explicit human confirmation');
savepoint before_receipt_commit;
select lives_ok($$select public.reconcile_source_receipt_v1((select value from stock_values where name='reconciledReceipt'))$$,'receipt and count can commit together');
rollback to savepoint before_receipt_commit;
select is((select status::text from public.recommendations where inventory_item_id=pg_temp.v('upstream')),'awaiting_receipt','crash before commit preserves pending delivery and rolls back receipt');
select lives_ok($$select public.reconcile_source_receipt_v1((select value from stock_values where name='reconciledReceipt'))$$,'physical receipt and complete count commit atomically');
select is(public.reconcile_source_receipt_v1((select value from stock_values where name='reconciledReceipt')),public.reconcile_source_receipt_v1((select value from stock_values where name='reconciledReceipt')),'lost receiving response returns original receipt');
select is((select quantity_on_hand from public.inventory_items where id=pg_temp.v('upstream')),24,'confirmed receipt never adds to the count that includes it');
select is((select received_qty from public.recommendations where inventory_item_id=pg_temp.v('upstream')),12,'twelve physical units recorded independently from the count');
select throws_ok($$select public.reconcile_source_receipt_v1((select value from stock_values where name='reconciledReceipt')||jsonb_build_object('requestId',gen_random_uuid()))$$,'23505','conflict: Verify the pending delivery and expected units','a new retry identity cannot receive the same delivery twice');
reset role;
select ok(not has_function_privilege('service_role','public.reconcile_source_receipt_v1(jsonb)','execute'),'worker cannot impersonate physical receiving confirmation');
select test_set_auth_uid((select user_id from stock_orgs where name='b'));
select throws_ok($$select public.reconcile_source_receipt_v1((select value from stock_values where name='reconciledReceipt'))$$,'42501','forbidden: Source unavailable','foreign tenant cannot use a receiving receipt');
select * from finish();
rollback;
