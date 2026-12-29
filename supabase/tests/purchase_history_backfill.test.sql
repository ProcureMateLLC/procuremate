begin;
\ir setup.sql
\ir fixtures/purchase-confirmation-input.sql
select no_plan();
create temp table history_orgs as select 'a' name,* from test_make_org('history-a')
 union all select 'b',* from test_make_org('history-b')
 union all select 'staff',* from test_make_org('history-staff');
update public.users set role='staff',organization_id=(select org_id from history_orgs where name='a')
 where id=(select user_id from history_orgs where name='staff');
create temp table history_ids(name text primary key,id uuid not null);
with made as (insert into public.invoices(organization_id,vendor_name,invoice_date,total_amount,review_status,paid_at)
 select org_id,'Legacy received','2024-01-01',123.45,'approved',now() from history_orgs where name='a' returning id)
insert into history_ids select 'legacy',id from made;
with made as (insert into public.invoices(organization_id,vendor_name,invoice_date)
 select org_id,'Fixture Supply','2025-02-28' from history_orgs where name='a' returning id)
insert into history_ids select 'confirmed',id from made;
insert into public.spend_events(organization_id,source,amount,unit_price,quantity,item_name)
 select org_id,'rec_accepted',2.99,2.99,null,'unit price only' from history_orgs where name='a';
insert into public.spend_events(organization_id,source,amount,unit_price,quantity,item_name)
 select org_id,'rec_accepted',999,999,null,'foreign' from history_orgs where name='b';
create temp table history_receipts(name text primary key,value jsonb);
grant select on history_orgs,history_ids to authenticated;
grant all on history_receipts to authenticated;
select test_set_auth_uid((select user_id from history_orgs where name='a'));
insert into history_receipts values ('purchase',public.confirm_purchase_invoice_v1(pg_temp.confirm_input((select id from history_ids where name='confirmed'))));
-- A second currency, unknown quantity, and an entirely unallocated amount.
insert into history_receipts values ('jpy',public.post_purchase_evidence_v1(jsonb_set(jsonb_set(jsonb_set(jsonb_set(jsonb_set(
 pg_temp.purchase_input('historical-jpy'),'{facts,0,money}','{"amountMinor":"9007199254740993","currency":"JPY","exponent":0}'),
 '{facts,0,allocations}','[]'),'{facts,0,unallocatedMinor}','"9007199254740993"'),'{facts,0,quantity}','null'),'{facts,0,unit}','null')));
insert into history_receipts values ('dry',public.load_purchase_history_v1(null,null,100));
select is((select value#>>'{summary,totalCount}' from history_receipts where name='dry'),'5','dry run covers all local sources and excludes the other tenant');
select is((select count(*) from public.purchase_history_runs),0::bigint,'dry run creates no run');
select is((select count(*) from public.purchase_history_entries),0::bigint,'dry run creates no entries');
select is((select count(*) from public.spend_events where measure_kind='verified_purchase'),2::bigint,'dry run creates no financial facts');
select is((select e->>'classification' from history_receipts,jsonb_array_elements(value->'entries') e where name='dry' and e->>'sourceType'='spend_event' and e#>>'{legacy,basis}'='unit_price_only'),'unverified_intent','unit-price-only acceptance is not a purchase');
select is((select e#>>'{legacy,quantity}' from history_receipts,jsonb_array_elements(value->'entries') e where name='dry' and e#>>'{legacy,basis}'='unit_price_only'),null,'unknown quantity never becomes one');
select is((select e->>'classification' from history_receipts,jsonb_array_elements(value->'entries') e where name='dry' and e->>'sourceId'=(select id::text from history_ids where name='legacy')),'needs_review','receiving approval and paid_at do not prove a purchase or payment');
select is((select e->>'classification' from history_receipts,jsonb_array_elements(value->'entries') e where name='dry' and e->>'sourceId'=(select id::text from history_ids where name='confirmed')),'evidence_only','confirmed invoice links existing purchase without duplicating it');
select is((select e#>>'{fact,businessDate}' from history_receipts,jsonb_array_elements(value->'entries') e where name='dry' and e->>'classification'='verified_fact' limit 1),'2025-02-28','historical original business date survives');
select is((select g->>'includedMinor' from history_receipts,jsonb_array_elements(value#>'{summary,amounts}') g where name='dry' and g->>'currency'='JPY'),'9007199254740993','cutover report preserves exact amounts above JS integer precision');
select is((select g->>'unallocatedMinor' from history_receipts,jsonb_array_elements(value#>'{summary,amounts}') g where name='dry' and g->>'currency'='JPY'),'9007199254740993','unallocated money is reported by original currency');
select is((select value#>>'{summary,unknownCurrencyCount}' from history_receipts where name='dry'),'2','legacy values lacking currency stay explicitly unknown');
insert into history_receipts values ('start',public.start_purchase_history_v1('65800000-0000-4000-8000-000000000001'));
select is(public.start_purchase_history_v1('65800000-0000-4000-8000-000000000001'),(select value from history_receipts where name='start'),'start retry returns the same immutable receipt');
select is((select count(*) from public.purchase_history_entries),5::bigint,'snapshot membership is persisted once');
select is(public.load_purchase_history_v1('65800000-0000-4000-8000-000000000001',null,100)#>>'{summary,complete}','false','partial scan does not claim a complete cutover');
-- Source change after snapshot remains a conflict, never a silently reused success.
reset role;
update public.invoices set total_amount=200 where id=(select id from history_ids where name='legacy');
select test_set_auth_uid((select user_id from history_orgs where name='a'));
insert into history_receipts values ('batch',public.process_purchase_history_v1('65800000-0000-4000-8000-000000000001','65800000-0000-4000-8000-000000000002',2));
select is(public.process_purchase_history_v1('65800000-0000-4000-8000-000000000001','65800000-0000-4000-8000-000000000002',2),(select value from history_receipts where name='batch'),'lost batch response returns the same receipt');
select throws_ok($$select public.process_purchase_history_v1('65800000-0000-4000-8000-000000000001','65800000-0000-4000-8000-000000000002',3)$$,'23505','History batch parameters changed','altered replay conflicts');
select is((select count(*) from public.purchase_history_entries where processed_at is not null),2::bigint,'retry does not advance the batch again');
select public.process_purchase_history_v1('65800000-0000-4000-8000-000000000001','65800000-0000-4000-8000-000000000003',100);
insert into history_receipts values ('done',public.load_purchase_history_v1('65800000-0000-4000-8000-000000000001',null,2));
select is((select value#>>'{summary,complete}' from history_receipts where name='done'),'true','resume finishes the complete frozen set');
select is(jsonb_array_length((select value->'entries' from history_receipts where name='done')),2,'conflict detail is bounded and paginated');
select ok((select value->>'nextCursor' is not null from history_receipts where name='done'),'more entries have an explicit cursor');
select is((select count(*) from public.purchase_history_entries where result->>'classification'='source_changed'),1::bigint,'changed source has a processing conflict receipt');
select is((select total_amount::text from public.invoices where id=(select id from history_ids where name='legacy')),'200.00','backfill preserves source data');
select is((select count(*) from public.spend_events where measure_kind='verified_purchase'),2::bigint,'processing never reposts existing facts or invents legacy purchases');
select is((select count(*) from public.inventory_changes),0::bigint,'no historical stock effects');
select throws_ok($$select public.load_purchase_history_v1(null,null,101)$$,'22023','History page size must be between 1 and 100','oversized page rejected');
select ok(not has_function_privilege('anon','public.start_purchase_history_v1(uuid)','execute'),'anonymous cannot start a run');
select ok(not has_function_privilege('service_role','public.start_purchase_history_v1(uuid)','execute'),'no arbitrary-tenant service role runner');
select ok(not has_function_privilege('authenticated','public.purchase_history_sources_v1()','execute'),'raw classifier is private');
select ok(not has_table_privilege('authenticated','public.purchase_history_entries','insert'),'client cannot forge processing entries');
select test_set_auth_uid((select user_id from history_orgs where name='b'));
select is((select count(*) from public.purchase_history_entries),0::bigint,'RLS hides other tenant scan details');
select throws_ok($$select public.load_purchase_history_v1('65800000-0000-4000-8000-000000000001',null,100)$$,'P0002','History run unavailable','foreign run cannot be read');
select throws_ok($$select public.process_purchase_history_v1('65800000-0000-4000-8000-000000000001','65800000-0000-4000-8000-000000000004',100)$$,'P0002','History run unavailable','foreign run cannot be processed');
select test_set_auth_uid((select user_id from history_orgs where name='staff'));
select throws_ok($$select public.load_purchase_history_v1(null,null,100)$$,'42501','Purchase history permission required','staff cannot read private history');
select throws_ok($$select public.start_purchase_history_v1('65800000-0000-4000-8000-000000000005')$$,'42501','Purchase history permission required','staff cannot start history processing');
-- New sources and later resolutions require a new immutable scan, not a rewrite
-- of a completed historical receipt. Test currencies, restricted evidence and
-- separate commitment/cash/credit measures against actual P02 posting.
reset role;
insert into public.retailer_orders(organization_id,provider,retailer,idempotency_key,ship_to,max_price_cents,status,provider_order_id)
 select org_id,'zinc','amazon','history-fixture','{"address":"Do not expose this fixture address"}',50000,'placing','unknown-provider-result'
 from history_orgs where name='a';
select test_set_auth_uid((select user_id from history_orgs where name='a'));
insert into history_receipts values ('restricted',public.post_purchase_evidence_v1(jsonb_set(
 pg_temp.purchase_input('restricted-history'),'{eligibility,ownAnalytics}','false')));
insert into history_receipts values ('commitment',public.post_purchase_evidence_v1(jsonb_set(
 pg_temp.purchase_input('history-commitment'),'{facts,0,measureKind}','"order_commitment"')));
insert into history_receipts values ('cash',public.post_purchase_evidence_v1(jsonb_set(jsonb_set(
 pg_temp.purchase_input('history-cash'),'{facts,0,measureKind}','"cash_settlement"'),'{facts,0,amountBasis}','"cash"')));
insert into history_receipts values ('credit',public.post_purchase_evidence_v1(jsonb_set(jsonb_set(jsonb_set(jsonb_set(jsonb_set(
 pg_temp.purchase_input('history-credit'),'{facts,0,vendorName}','"Fixture Supply"'),'{facts,0,measureKind}','"supplier_credit"'),'{facts,0,money,amountMinor}','"-100"'),
 '{facts,0,allocations,0,amountMinor}','"-100"'),'{facts,0,originalEventId}',(select value#>'{purchase,events,0,eventId}' from history_receipts where name='purchase'))));
insert into history_receipts values ('expanded',public.load_purchase_history_v1(null,null,100));
select is((select value#>>'{summary,totalCount}' from history_receipts where name='expanded'),'10','new preview includes new rows without a historical cap');
select is(public.load_purchase_history_v1('65800000-0000-4000-8000-000000000001',null,100)#>>'{summary,totalCount}','5','old scan retains original source membership');
select is((select e->>'classification' from history_receipts,jsonb_array_elements(value->'entries') e where name='expanded' and e->>'sourceType'='order'),'needs_review','unknown external order outcome is not a settled purchase');
select is((select e#>>'{legacy,basis}' from history_receipts,jsonb_array_elements(value->'entries') e where name='expanded' and e->>'sourceType'='order'),'maximum_order_exposure','maximum exposure is not a purchase total');
select ok(not (select value::text like '%Do not expose%' from history_receipts where name='expanded'),'source fingerprint does not expose shipping payload');
reset role;
with product as (insert into public.canonical_items(canonical_name,vertical,category,unit_of_measure) values('History test item','other','consumable','each') returning id),
 item as (insert into public.inventory_items(organization_id,canonical_item_id,display_name,unit,quantity_on_hand)
  select o.org_id,p.id,'History test item','each',0 from history_orgs o cross join product p where o.name='a' returning id),
 line as (insert into public.retailer_order_lines(retailer_order_id,inventory_item_id,product_url,quantity,unit_price_cents)
  select r.id,i.id,'https://example.invalid/fixture',1,100 from public.retailer_orders r cross join item i
  where r.organization_id=(select org_id from history_orgs where name='a') returning id)
update public.spend_evidence_allocations set order_line_id=(select id from line)
 where spend_event_id=(select (value#>>'{purchase,events,0,eventId}')::uuid from history_receipts where name='purchase') and allocation_basis='document_line';
select test_set_auth_uid((select user_id from history_orgs where name='a'));
select is((select e->>'classification' from jsonb_array_elements(public.load_purchase_history_v1(null,null,100)->'entries') e where e->>'sourceType'='order'),
 'needs_review','one linked line cannot verify the whole order or its currency');
select is((select jsonb_array_length(e->'linkedFactIds') from jsonb_array_elements(public.load_purchase_history_v1(null,null,100)->'entries') e where e->>'sourceType'='order'),
 1,'partial order link stays visible for reconciliation');
select is((select g->>'excludedMinor' from history_receipts,jsonb_array_elements(value#>'{summary,amounts}') g where name='expanded' and g->>'currency'='USD' and g->>'measureKind'='verified_purchase'),'100','ineligible known money is reported separately in original currency');
select is((select g->>'includedMinor' from history_receipts,jsonb_array_elements(value#>'{summary,amounts}') g where name='expanded' and g->>'currency'='USD' and g->>'measureKind'='verified_purchase'),'10000','restricted evidence is not included in purchases');
select is((select g->>'includedMinor' from history_receipts,jsonb_array_elements(value#>'{summary,amounts}') g where name='expanded' and g->>'measureKind'='supplier_credit'),'-100','supplier credit stays its own negative measure');
select is((select g->>'includedMinor' from history_receipts,jsonb_array_elements(value#>'{summary,amounts}') g where name='expanded' and g->>'measureKind'='order_commitment'),'100','commitment stays distinct from purchases');
select is((select g->>'amountBasis' from history_receipts,jsonb_array_elements(value#>'{summary,amounts}') g where name='expanded' and g->>'measureKind'='cash_settlement'),'cash','payment stays a cash measure');
select ok((select not (value#>>'{summary,legacyTotalsComparable}')::boolean from history_receipts where name='expanded'),'incompatible legacy totals are not silently reproduced');
-- Exercise complete keyset traversal, not only the first page.
create temp table history_pages(value jsonb);
grant all on history_pages to authenticated;
insert into history_pages with recursive pages as (
 select public.load_purchase_history_v1(null,null,2) v
 union all select public.load_purchase_history_v1(null,v->>'nextCursor',2) from pages where v->>'nextCursor' is not null
) select v from pages;
select is((select count(*) from history_pages,jsonb_array_elements(value->'entries')),10::bigint,'keyset pagination reaches every source exactly once');
select is((select count(distinct e->>'key') from history_pages,jsonb_array_elements(value->'entries') e),10::bigint,'pagination has no duplicates');
select public.start_purchase_history_v1('65800000-0000-4000-8000-000000000006');
reset role;
select throws_ok($$delete from public.retailer_orders where organization_id=(select org_id from history_orgs where name='a')$$,
 '23503',null,'linked order evidence cannot be destructively removed');
delete from public.invoices where id=(select id from history_ids where name='legacy');
select test_set_auth_uid((select user_id from history_orgs where name='a'));
select public.process_purchase_history_v1('65800000-0000-4000-8000-000000000006','65800000-0000-4000-8000-000000000007',100);
select is((select result->>'reason' from public.purchase_history_entries where run_id='65800000-0000-4000-8000-000000000006' and snapshot->>'sourceId'=(select id::text from history_ids where name='legacy')),
 'source_removed_after_snapshot','deleted source retains a visible conflict and original provenance');
insert into public.spend_events(organization_id,source,amount,unit_price,quantity,item_name)
 select org_id,'rec_accepted',n,n,null,'Additional unverified source' from history_orgs cross join generate_series(1,105) n where name='a';
select is(public.load_purchase_history_v1(null,null,100)#>>'{summary,totalCount}','114','complete summary is not capped by the detail page size');
select is(jsonb_array_length(public.load_purchase_history_v1(null,null,100)->'entries'),100,'large source population remains bounded on the wire');
reset role;
update public.invoices set file_url='replacement-unverified-file' where id=(select id from history_ids where name='confirmed');
select test_set_auth_uid((select user_id from history_orgs where name='a'));
select is((select e->>'reason' from jsonb_array_elements(public.load_purchase_history_v1(null,null,100)->'entries') e where e->>'sourceId'=(select id::text from history_ids where name='confirmed')),
 'confirmed_source_path_changed','a replacement source file does not inherit old financial confirmation');
select is((select count(*) from public.spend_events where measure_kind='verified_purchase'),3::bigint,'source mismatch preserves original financial facts, including restricted evidence');
select * from finish();
rollback;
