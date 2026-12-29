begin;
\ir setup.sql
\ir fixtures/purchase-confirmation-input.sql
select no_plan();
create temp table confirmation_orgs as
 select 'a' name,* from test_make_org('confirmation-a') union all
 select 'b',* from test_make_org('confirmation-b') union all
 select 'staff',* from test_make_org('confirmation-staff');
update public.users set role='staff',organization_id=(select org_id from confirmation_orgs where name='a')
 where id=(select user_id from confirmation_orgs where name='staff');
create temp table confirmation_invoices as
 with made as (insert into public.invoices(organization_id,vendor_name,invoice_date)
  select o.org_id,n,'2025-02-28' from confirmation_orgs o cross join unnest(array[
   'order','purchase','payment','receipt','equal','rejected','held','bad','replay','credit','refund','other-refund','mapped','partial-1','partial-2'
  ]) n where o.name='a' returning id,vendor_name)
 select id,vendor_name name from made;
with made as (
 insert into public.invoices(organization_id,vendor_name,invoice_date)
 select org_id,'Foreign','2025-02-28' from confirmation_orgs where name='b' returning id)
insert into confirmation_invoices select id,'foreign' from made;
create temp table confirmation_results(name text primary key, input jsonb, receipt jsonb);
grant select on confirmation_orgs,confirmation_invoices to authenticated;
grant all on confirmation_results to authenticated;
select ok(not has_function_privilege('anon','public.confirm_purchase_invoice_v1(jsonb)','execute'),'anonymous cannot confirm');
select ok(not has_function_privilege('service_role','public.confirm_purchase_invoice_v1(jsonb)','execute'),'no arbitrary-tenant service-role confirmation');
select ok(not has_function_privilege('authenticated','public.purchase_allocate_fact_v1(uuid,uuid,uuid,text)','execute'),'allocation helper is private');
select ok(not has_table_privilege('authenticated','public.invoice_purchase_reviews','insert'),'clients cannot forge financial review states');
select ok(not has_table_privilege('authenticated','public.invoice_purchase_reviews','update'),'clients cannot rewrite review receipts');
select ok(not has_function_privilege('anon','public.load_purchase_reconciliation_v1(uuid)','execute'),'anonymous cannot read reconciliation');
select ok(not has_function_privilege('authenticated','public.purchase_match_candidates_v1(jsonb)','execute'),'match helper cannot bypass private review');
select ok((select provolatile='s' and not prosecdef from pg_proc where oid='public.load_purchase_reconciliation_v1(uuid)'::regprocedure),
 'financial reader uses one stable snapshot and caller RLS');
select test_set_auth_uid((select user_id from confirmation_orgs where name='a'));
insert into confirmation_results select 'order',i,public.confirm_purchase_invoice_v1(i)
 from (select pg_temp.confirm_input(id,'order_commitment','15000') i from confirmation_invoices where name='order') q;
insert into confirmation_results select 'purchase',i,public.confirm_purchase_invoice_v1(i) from (
 select jsonb_set(pg_temp.confirm_input(id),'{command,links}',jsonb_build_array(jsonb_build_object(
  'sourceLineId','line-1','targetEventId',(select receipt#>'{purchase,events,0,eventId}' from confirmation_results where name='order'),
  'amountMinor','10000'))) i from confirmation_invoices where name='purchase') q;
select is((select receipt->>'state' from confirmation_results where name='purchase'),'confirmed','explicit purchase posts');
select is(public.confirm_purchase_invoice_v1((select input from confirmation_results where name='purchase')),
 (select receipt from confirmation_results where name='purchase'),'lost response retry returns original receipt');
insert into confirmation_results select 'payment',i,public.confirm_purchase_invoice_v1(i) from (
 select jsonb_set(pg_temp.confirm_input(id,'cash_settlement','7000'),'{command,links}',jsonb_build_array(jsonb_build_object(
  'sourceLineId','line-1','targetEventId',(select receipt#>'{purchase,events,0,eventId}' from confirmation_results where name='purchase'),
  'amountMinor','7000'))) i from confirmation_invoices where name='payment') q;
insert into confirmation_results select 'receipt',i,public.confirm_purchase_invoice_v1(i) from (
 select jsonb_build_object('command',jsonb_build_object('version','purchase-confirmation-v1','action','link','invoiceId',id,
  'identity',jsonb_set((select input#>'{command,identity}' from confirmation_results where name='purchase'),'{grossMinor}','"4000"'),
  'claimId',(select receipt#>'{purchase,claimId}' from confirmation_results where name='purchase'),'documentType','receipt',
  'lines',jsonb_build_array(jsonb_build_object('eventId',(select receipt#>'{purchase,events,0,eventId}' from confirmation_results where name='purchase'),
   'lineId','receipt-line','amountMinor','4000','quantity',null,'inventoryChangeId',null,'orderLineId',null))),
   'sourceHash',null,'expectedFilePath',null) i from confirmation_invoices where name='receipt') q;
select is((select count(*) from public.spend_events where measure_kind='verified_purchase'),1::bigint,'invoice and partial receipt evidence are one purchase');
select is((select count(*) from public.purchase_evidence),4::bigint,'order, invoice, payment and receipt retain independent evidence');
select is((select sum(amount_minor)::text from public.spend_events where measure_kind='cash_settlement'),'7000','paid is a separate fact');
select is((select amount_minor::text from public.spend_events where measure_kind='order_commitment'), '15000','original commitment remains visible');
select is((select (s.amount_minor-coalesce(sum(a.amount_minor),0))::text from public.spend_events s
 left join public.spend_evidence_allocations a on a.related_event_id=s.id and a.allocation_basis='financial_fact'
 where s.measure_kind='order_commitment' group by s.id),'5000','partial invoicing leaves correct residual commitment');
select is((select count(*) from public.inventory_changes),0::bigint,'financial confirmation never receives stock');
select is((select count(*) from public.invoices where review_status='approved'),0::bigint,'financial confirmation does not approve old receiving states');
select is((select count(*) from public.invoices where paid_at is not null),0::bigint,'invoice evidence does not mark a bill paid');
select is(jsonb_array_length(public.load_purchase_reconciliation_v1((select (receipt#>>'{purchase,claimId}')::uuid from confirmation_results where name='purchase'))->'facts'),
 3,'snapshot follows order and payment into the purchase component');
select is(public.load_purchase_reconciliation_v1((select (receipt#>>'{purchase,claimId}')::uuid from confirmation_results where name='purchase')),
 public.load_purchase_reconciliation_v1((select (receipt#>>'{purchase,claimId}')::uuid from confirmation_results where name='order')),
 'either purchase or order entry point returns the identical connected facts');

insert into confirmation_results select 'equal',i,public.confirm_purchase_invoice_v1(i) from (
 select jsonb_set(pg_temp.confirm_input(id),'{command,identity,reference}','"INV-2"') i from confirmation_invoices where name='equal') q;
select is((select receipt->>'state' from confirmation_results where name='equal'),'needs_review','equal value/date remains an explicit review candidate');
select is((select count(*) from public.spend_events where measure_kind='verified_purchase'),1::bigint,'ambiguous proposal stays unposted');
select is((select receipt#>>'{candidates,0,reason}' from confirmation_results where name='equal'),'supplier_date_amount','match explains evidence basis');
select is(public.confirm_purchase_invoice_v1(jsonb_set((select input from confirmation_results where name='equal'),'{command,distinctPurchase}','true'))->>'state',
 'confirmed','operator can confirm legitimate distinct equal-value purchase');
select is((select count(*) from public.spend_events where measure_kind='verified_purchase'),2::bigint,'equal value is not deduplicated automatically');
create function pg_temp.preview_identity(p_identity jsonb) returns jsonb language sql as $$
 select public.confirm_purchase_invoice_v1(jsonb_build_object('command',jsonb_build_object('version','purchase-confirmation-v1',
 'invoiceId',(select id from confirmation_invoices where name='bad'),'action','preview','identity',p_identity),
 'sourceHash',null,'expectedFilePath',null))->'candidates'
$$;
select is(jsonb_array_length(pg_temp.preview_identity(jsonb_set((select input#>'{command,identity}' from confirmation_results where name='purchase'),'{reference}','"OTHER"'))),
 2,'multiple equal-value purchases remain separate review candidates');
select is(pg_temp.preview_identity(jsonb_set(jsonb_set((select input#>'{command,identity}' from confirmation_results where name='purchase'),
 '{supplier}','"  FIXTURE   Supply "'),'{grossMinor}','"4000"'))#>>'{0,reason}','supplier_reference','normalized supplier and reference propose a partial-document match');
select is(pg_temp.preview_identity(jsonb_set((select input#>'{command,identity}' from confirmation_results where name='purchase'),'{currency}','"EUR"')),
 '[]'::jsonb,'matching never equates different currencies');
select is(pg_temp.preview_identity(jsonb_set((select input#>'{command,identity}' from confirmation_results where name='purchase'),'{exponent}','3')),
 '[]'::jsonb,'matching never equates different precision');
select is(pg_temp.preview_identity(jsonb_set((select input#>'{command,identity}' from confirmation_results where name='purchase'),'{supplier}','"Other Supplier"')),
 '[]'::jsonb,'amount/date alone across suppliers does not propose a match');
select throws_ok($$select public.confirm_purchase_invoice_v1(jsonb_set(input,'{command,identity,reference}','"changed"')) from confirmation_results where name='purchase'$$,
 '23505','conflict: This invoice already has a financial review decision','changed retry conflicts');

select is(public.confirm_purchase_invoice_v1(jsonb_build_object('command',jsonb_build_object('version','purchase-confirmation-v1','invoiceId',id,'action','reject'),
 'sourceHash',null,'expectedFilePath',null))->>'state','rejected','rejection persisted without financial effects') from confirmation_invoices where name='rejected';
select throws_ok($$select public.confirm_purchase_invoice_v1(pg_temp.confirm_input(id)) from confirmation_invoices where name='rejected'$$,
 '23505','conflict: This invoice already has a financial review decision','rejected document cannot later post');
select is(public.confirm_purchase_invoice_v1(jsonb_build_object('command',jsonb_build_object('version','purchase-confirmation-v1','invoiceId',id,'action','hold'),
 'sourceHash',null,'expectedFilePath',null))->>'state','held','unresolved document stays held') from confirmation_invoices where name='held';

-- A late over-allocation rolls back the new financial claim, evidence, fact and receipt together.
select throws_ok($$select public.confirm_purchase_invoice_v1(jsonb_set(pg_temp.confirm_input(id,'cash_settlement','4000'),'{command,links}',
 jsonb_build_array(jsonb_build_object('sourceLineId','line-1','targetEventId',(select receipt#>'{purchase,events,0,eventId}' from confirmation_results where name='purchase'),'amountMinor','4000'))))
 from confirmation_invoices where name='bad'$$,'22023','invalid: Allocation exceeds remaining target amount','overpayment stays unallocated until explicitly resolved');
select is((select count(*) from public.spend_events where measure_kind='cash_settlement'),1::bigint,'late failure creates no extra payment');
select is((select count(*) from public.invoice_purchase_reviews r join confirmation_invoices i on i.id=r.invoice_id where i.name='bad'),0::bigint,'failed confirmation leaves no false success receipt');
select throws_ok($$select public.confirm_purchase_invoice_v1(jsonb_set(pg_temp.confirm_input(id),'{command,identity,grossMinor}','"1"')) from confirmation_invoices where name='bad'$$,
 '22023','invalid: Financial lines must reconcile to the original document amount','balance due cannot replace original gross');
select throws_ok($$select public.confirm_purchase_invoice_v1(pg_temp.confirm_input(id)||'{"organizationId":"forged"}') from confirmation_invoices where name='bad'$$,
 '22023','Invalid purchase evidence shape','caller cannot choose tenant');
select throws_ok($$select public.confirm_purchase_invoice_v1(pg_temp.confirm_input(id)) from confirmation_invoices where name='foreign'$$,
 '42501','forbidden: Invoice unavailable','foreign invoice unavailable');
select throws_ok($$select public.confirm_purchase_invoice_v1(jsonb_set(pg_temp.confirm_input(id),'{expectedFilePath}','"different"')) from confirmation_invoices where name='bad'$$,
 '23505','conflict: The invoice file changed; reload before confirming','file read and confirmation cannot race a changed path');

insert into confirmation_results select 'credit',i,public.confirm_purchase_invoice_v1(i) from (
 select jsonb_set(pg_temp.confirm_input(id,'supplier_credit','-2000'),'{command,purchase,facts,0,originalEventId}',
  (select receipt#>'{purchase,events,0,eventId}' from confirmation_results where name='purchase')) i from confirmation_invoices where name='credit') q;
insert into confirmation_results select 'refund',i,public.confirm_purchase_invoice_v1(i) from (
 select jsonb_set(jsonb_set(pg_temp.confirm_input(id,'cash_refund','-2000'),'{command,purchase,facts,0,originalEventId}',
  (select receipt#>'{purchase,events,0,eventId}' from confirmation_results where name='payment')),
  '{command,links}',jsonb_build_array(jsonb_build_object('sourceLineId','line-1','targetEventId',
   (select receipt#>'{purchase,events,0,eventId}' from confirmation_results where name='purchase'),'amountMinor','-2000'))) i
 from confirmation_invoices where name='refund') q;
select is((select sum(amount_minor)::text from public.spend_events where measure_kind in ('cash_settlement','cash_refund')),'5000','cash refund reduces paid separately');
select is((select sum(amount_minor)::text from public.spend_events where measure_kind='supplier_credit'),'-2000','credit reduces purchased separately');
select is((select sum(amount_minor)::text from public.spend_evidence_allocations where related_event_id=(select (receipt#>>'{purchase,events,0,eventId}')::uuid from confirmation_results where name='order')),'10000','credit does not reopen the fulfilled order');
select is(jsonb_array_length(public.load_purchase_reconciliation_v1((select (receipt#>>'{purchase,claimId}')::uuid from confirmation_results where name='purchase'))->'facts'),
 5,'snapshot includes later credit and payment refund amendments');
select is(jsonb_array_length(public.load_purchase_reconciliation_v1((select (receipt#>>'{purchase,claimId}')::uuid from confirmation_results where name='purchase'))->'allocations'),
 3,'snapshot includes refund allocation without duplicating document evidence');
select throws_ok($$select public.confirm_purchase_invoice_v1(jsonb_set(jsonb_set(jsonb_set(pg_temp.confirm_input(id,'cash_refund','-6000'),
 '{command,purchase,facts,0,originalEventId}',(select receipt#>'{purchase,events,0,eventId}' from confirmation_results where name='payment')),
 '{command,links}',jsonb_build_array(jsonb_build_object('sourceLineId','line-1','targetEventId',(select receipt#>'{purchase,events,0,eventId}' from confirmation_results where name='purchase'),'amountMinor','-6000'))),
 '{command,identity,reference}','"refund-too-large"')) from confirmation_invoices where name='other-refund'$$,
  '22023','invalid: Refund exceeds allocated original payment','cannot refund more than this payment allocated');

select is(public.confirm_purchase_invoice_v1(jsonb_set(jsonb_set(pg_temp.confirm_input(id,'cash_settlement','-1000'),
 '{command,purchase,facts,0,originalEventId}',(select receipt#>'{purchase,events,0,eventId}' from confirmation_results where name='payment')),
 '{command,links}',jsonb_build_array(jsonb_build_object('sourceLineId','line-1','targetEventId',
  (select receipt#>'{purchase,events,0,eventId}' from confirmation_results where name='purchase'),'amountMinor','-1000'))))->>'state',
 'confirmed','linked payment correction can reduce its own allocation') from confirmation_invoices where name='other-refund';
select throws_ok($$select public.confirm_purchase_invoice_v1(jsonb_set(jsonb_set(jsonb_set(pg_temp.confirm_input(id,'verified_purchase','-1000'),
 '{command,distinctPurchase}','true'),'{command,purchase,facts,0,originalEventId}',
 (select r.receipt#>'{purchase,events,0,eventId}' from public.invoice_purchase_reviews r join confirmation_invoices i on i.id=r.invoice_id where i.name='equal')),
 '{command,links}',jsonb_build_array(jsonb_build_object('sourceLineId','line-1','targetEventId',
 (select receipt#>'{purchase,events,0,eventId}' from confirmation_results where name='order'),'amountMinor','-1000')))) from confirmation_invoices where name='bad'$$,
 '22023','invalid: Reversal exceeds original purchase allocation','a correction cannot release another purchase order allocation');

-- Stock already arrived through the existing receiving system. Financial review
-- can reference those two receipts but cannot replay either movement.
reset role;
create temp table confirmation_stock as
 with product as (insert into public.canonical_items(canonical_name,vertical,category,unit_of_measure)
   values('Exact receiving cable','other','consumable','each') returning id),
 item as (insert into public.inventory_items(organization_id,canonical_item_id,display_name,unit,quantity_on_hand)
   select o.org_id,p.id,'Exact receiving cable','each',10 from confirmation_orgs o cross join product p where o.name='a'
   returning id,organization_id)
 select * from item;
create temp table confirmation_stock_receipts as
 with made as (insert into public.inventory_changes(organization_id,inventory_item_id,quantity_delta,source)
   select s.organization_id,s.id,q,'vendor_delivery' from confirmation_stock s cross join unnest(array[4,6]) q returning id,quantity_delta)
 select * from made;
grant select on confirmation_stock,confirmation_stock_receipts to authenticated;
select test_set_auth_uid((select user_id from confirmation_orgs where name='a'));
insert into confirmation_results select 'mapped',i,public.confirm_purchase_invoice_v1(i) from (
 select jsonb_set(jsonb_set(jsonb_set(jsonb_set(jsonb_set(pg_temp.confirm_input(id),'{command,distinctPurchase}','true'),
  '{command,purchase,facts,0,inventoryItemId}',(select to_jsonb(id) from confirmation_stock)),
  '{command,purchase,facts,0,quantity}','"10"'),'{command,purchase,facts,0,unit}','"each"'),
  '{command,purchase,facts,0,mapping}','{"supplier":"Fixture Supply","listingId":"SKU-10","variant":"exact-cable","listingUnit":"each","trackingUnit":"each","numerator":"1","denominator":"1"}') i
 from confirmation_invoices where name='mapped') q;
insert into confirmation_results select 'partial-'||s.quantity_delta::text,i,public.confirm_purchase_invoice_v1(i) from confirmation_stock_receipts s cross join lateral (
 select jsonb_build_object('command',jsonb_build_object('version','purchase-confirmation-v1','action','link','documentType','receipt','invoiceId',inv.id,
  'identity',jsonb_set((select input#>'{command,identity}' from confirmation_results where name='mapped'),'{grossMinor}',to_jsonb((s.quantity_delta*1000)::text)),
  'claimId',(select receipt#>'{purchase,claimId}' from confirmation_results where name='mapped'),
  'lines',jsonb_build_array(jsonb_build_object('eventId',(select receipt#>'{purchase,events,0,eventId}' from confirmation_results where name='mapped'),
   'lineId','partial-receipt','amountMinor',(s.quantity_delta*1000)::text,'quantity',s.quantity_delta::text,'inventoryChangeId',s.id,'orderLineId',null))),
   'sourceHash',null,'expectedFilePath',null) i from confirmation_invoices inv where inv.name=case when s.quantity_delta=4 then 'partial-1' else 'partial-2' end) input;
select is((select quantity_on_hand from public.inventory_items where id=(select id from confirmation_stock)),10,'financial confirmation never adds stock already received');
select is((select count(*) from public.inventory_changes),2::bigint,'both original partial receipts remain unchanged');
select is((select sum(exact_quantity::numeric)::text from public.spend_evidence_allocations where inventory_change_id in (select id from confirmation_stock_receipts)),
 '10','two explicit receipt allocations account for their separate quantities');
select is((select count(*) from public.spend_events where inventory_item_id=(select id from confirmation_stock)),1::bigint,'two partial physical receipts still evidence one financial purchase');
select is((select listing_id from public.verified_supplier_product_mappings where canonical_item_id=(select canonical_item_id from public.inventory_items where id=(select id from confirmation_stock))),
 'SKU-10','verified supplier SKU correction persists through the shared P02 core');

select test_set_auth_uid((select user_id from confirmation_orgs where name='b'));
select is((select count(*) from public.invoice_purchase_reviews),0::bigint,'tenant cannot see another financial review');
select is((select count(*) from public.purchase_fact_allocations_v1),0::bigint,'tenant cannot see another allocation');
select is(public.load_purchase_reconciliation_v1((select (receipt#>>'{purchase,claimId}')::uuid from confirmation_results where name='purchase')),
 null::jsonb,'another tenant receives unavailable, not financial facts');
select test_set_auth_uid((select user_id from confirmation_orgs where name='staff'));
select is((select count(*) from public.invoice_purchase_reviews),0::bigint,'staff sees no private financial review');
select throws_ok($$select public.load_purchase_reconciliation_v1((select (receipt#>>'{purchase,claimId}')::uuid from confirmation_results where name='purchase'))$$,
 '42501','forbidden: Purchase reconciliation permission required','staff cannot read private reconciliation through RPC');
select throws_ok($$select public.confirm_purchase_invoice_v1(pg_temp.confirm_input(id)) from confirmation_invoices where name='held'$$,
 '42501','forbidden: Purchase confirmation permission required','staff cannot confirm via direct RPC');
select * from finish();
rollback;
