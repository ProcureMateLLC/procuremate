begin;
\ir setup.sql
select no_plan();

\ir fixtures/purchasing-evidence-input.sql
create temp table purchase_test_orgs as
  select 'a' as name, * from test_make_org('purchase-a') union all
  select 'b', * from test_make_org('purchase-b') union all
  select 'staff', * from test_make_org('purchase-staff');
update public.users set role = 'staff', organization_id = (select org_id from purchase_test_orgs where name='a')
 where id = (select user_id from purchase_test_orgs where name='staff');
create temp table purchase_test_invoices as
 with made as (insert into public.invoices(organization_id,vendor_name,invoice_date)
   select org_id,'Private supplier','2025-02-28' from purchase_test_orgs where name='b' returning id)
 select id from made;
create temp table purchase_test_receipts(input jsonb, receipt jsonb);
create temp table purchase_test_items as
 with product as (insert into public.canonical_items(canonical_name,vertical,category,unit_of_measure)
   values('Exact cable SKU','other','consumable','each') returning id),
 items as (insert into public.inventory_items(organization_id,canonical_item_id,display_name,unit,quantity_on_hand)
   select o.org_id,p.id,'Exact cable SKU','each',20 from product p cross join purchase_test_orgs o where o.name in ('a','b')
   returning id, organization_id)
 select * from items;
grant select on purchase_test_orgs, purchase_test_invoices to authenticated;
grant select on purchase_test_items to authenticated;
grant all on purchase_test_receipts to authenticated;

select ok(not has_function_privilege('anon','public.post_purchase_evidence_v1(jsonb)','execute'), 'anonymous cannot post');
select ok(not has_function_privilege('service_role','public.post_purchase_evidence_v1(jsonb)','execute'), 'no service-role arbitrary-tenant posting');
select ok(not has_function_privilege('authenticated','public.purchase_assert_object_v1(jsonb,text[],text[])','execute'), 'validation helper is not public RPC');
select ok(not has_table_privilege('authenticated','public.purchase_source_claims','insert'), 'clients cannot forge claims');
select ok(not has_table_privilege('authenticated','public.purchase_evidence','update'), 'clients cannot rewrite evidence');
select ok(not has_table_privilege('authenticated','public.purchase_projection_outbox','insert'), 'clients cannot enqueue projections');

select test_set_auth_uid((select user_id from purchase_test_orgs where name='a'));
insert into purchase_test_receipts select pg_temp.purchase_input(), public.post_purchase_evidence_v1(pg_temp.purchase_input());
select is((select count(*) from public.spend_events where verification_state='verified'), 1::bigint, 'one financial fact');
select is((select count(*) from public.purchase_source_claims), 1::bigint, 'one economic revision claim');
select is((select count(*) from public.purchase_evidence), 1::bigint, 'one evidence document');
select is((select count(*) from public.purchase_projection_outbox where projected_at is null), 1::bigint, 'one pending projection');
select is((select amount_minor::text from public.spend_events where verification_state='verified'), '100', 'minor amount exact');
select is((select business_date::text from public.spend_events where verification_state='verified'), '2025-02-28', 'historical business date preserved');
select ok((select exact_quantity is null and source_occurred_at is null and amount is null and quantity is null
  from public.spend_events where verification_state='verified'), 'unknown quantity/time remain unknown, legacy money not filled');
select is((select count(*) from public.inventory_changes), 0::bigint, 'invoice posting makes no physical stock movement');
select is((select count(*) from public.spend_events where measure_kind in ('cash_settlement','cash_refund')), 0::bigint, 'invoice posting makes no payment');
select is(public.post_purchase_evidence_v1(pg_temp.purchase_input()), (select receipt from purchase_test_receipts), 'replay returns identical receipt');
select is((select count(*) from public.spend_events where verification_state='verified'), 1::bigint, 'replay has no second effect');
select throws_ok($$select public.post_purchase_evidence_v1(jsonb_set(pg_temp.purchase_input(),'{evidence,documentId}','"other-doc"'))$$,
  '23505','Purchase revision already has different evidence','changed replay conflicts');

-- A late failure happens after claim, evidence, and financial row insertion; all roll back.
select throws_ok($$select public.post_purchase_evidence_v1(jsonb_set(pg_temp.purchase_input('bad-split'),'{facts,0,unallocatedMinor}','"1"'))$$,
  '22023','Allocations do not conserve the exact amount','failed split rolls back transaction');
select is((select count(*) from public.purchase_source_claims), 1::bigint, 'no orphan claim after failure');
select is((select count(*) from public.purchase_evidence), 1::bigint, 'no orphan document after failure');
select is((select count(*) from public.spend_events where verification_state='verified'), 1::bigint, 'no partial financial fact');
select is((select count(*) from public.spend_evidence_allocations), 1::bigint, 'no partial allocation');
select is((select count(*) from public.purchase_projection_outbox), 1::bigint, 'no orphan projection');

select throws_ok($$select public.post_purchase_evidence_v1(pg_temp.purchase_input('tenant') || jsonb_build_object('organizationId',gen_random_uuid()))$$,
  '22023','Invalid purchase evidence shape','tenant cannot be selected by service input');
select throws_ok($$select public.post_purchase_evidence_v1(jsonb_set(pg_temp.purchase_input('provider'),'{source,provider}','"square"'))$$,
  '22023','Verified provider connection integration is required','unverified provider input is not a production stub');
select throws_ok($$select public.post_purchase_evidence_v1(jsonb_set(pg_temp.purchase_input('rights'),'{eligibility,crossOrg}','true'))$$,
  '22023','Unsupported evidence use rights','cross-business use cannot be opted in by input');
select throws_ok($$select public.post_purchase_evidence_v1(jsonb_set(pg_temp.purchase_input('foreign-invoice'),'{evidence,invoiceId}',(select to_jsonb(id) from purchase_test_invoices)))$$,
  '42501','Evidence reference unavailable','foreign document cannot be linked');
select throws_ok($$select public.post_purchase_evidence_v1(jsonb_set(pg_temp.purchase_input('foreign-buyer'),'{buyerUserId}',(select to_jsonb(user_id) from purchase_test_orgs where name='b')))$$,
  '42501','Buyer reference unavailable','foreign buyer cannot be attributed');
select throws_ok($$select public.post_purchase_evidence_v1(jsonb_set(pg_temp.purchase_input('foreign-product'),'{facts,0,inventoryItemId}',
  (select to_jsonb(id) from purchase_test_items where organization_id=(select org_id from purchase_test_orgs where name='b'))))$$,
  '42501','Product reference unavailable','foreign stock cannot be linked');
select throws_ok($$select public.post_purchase_evidence_v1(jsonb_set(pg_temp.purchase_input('float'),'{facts,0,money,amountMinor}','1.5'))$$,
  '22023','Exact amount and currency metadata required','floating JSON money rejected before numeric rounding');
select throws_ok($$select public.post_purchase_evidence_v1(jsonb_set(pg_temp.purchase_input('precision'),'{facts,0,money,exponent}','3'))$$,
  '22023','Conflicting currency precision','currency exponent conflict refused');
select throws_ok($$select public.post_purchase_evidence_v1(jsonb_set(pg_temp.purchase_input('units'),'{facts,0,quantity}','"1.25"'))$$,
  '22023','Exact quantity and known unit required','no guessed counting unit');
select throws_ok($$select public.post_purchase_evidence_v1(jsonb_set(pg_temp.purchase_input(),'{source,revision}','"2"'))$$,
  '22023','Credit or revision must link its original financial fact','revision cannot add a cumulative total again');

-- Linked credit is a separate financial fact and keeps original currency/product dimensions.
insert into purchase_test_receipts(input, receipt)
 select credit, public.post_purchase_evidence_v1(credit) from (
   select jsonb_set(jsonb_set(jsonb_set(jsonb_set(jsonb_set(pg_temp.purchase_input('credit-1'),
     '{facts,0,measureKind}','"supplier_credit"'),'{facts,0,money,amountMinor}','"-20"'),
     '{facts,0,allocations,0,amountMinor}','"-20"'),'{facts,0,originalEventId}',receipt#>'{events,0,eventId}'),
     '{evidence,documentType}','"credit_note"') credit from purchase_test_receipts limit 1
 ) t;
select is((select sum(amount_minor)::text from public.spend_events where measure_kind in ('verified_purchase','supplier_credit')), '80', 'credit reduces purchase by exact minor units');
select is(public.post_purchase_evidence_v1((select input from purchase_test_receipts where input#>>'{source,objectId}'='credit-1')),
  (select receipt from purchase_test_receipts where input#>>'{source,objectId}'='credit-1'), 'credit replay is exactly once');
select throws_ok($$select public.post_purchase_evidence_v1(jsonb_set(jsonb_set(input,'{source,objectId}','"credit-fx"'),'{facts,0,money,currency}','"EUR"')) from purchase_test_receipts where input#>>'{source,objectId}'='credit-1'$$,
  '22023','Amendment must preserve original purchase dimensions','credit cannot silently convert currency');

-- Large values survive SQL and a split without going through JS number precision.
select lives_ok($$select public.post_purchase_evidence_v1(jsonb_set(jsonb_set(pg_temp.purchase_input('large'),
  '{facts,0,money,amountMinor}','"900719925474099301"'),'{facts,0,allocations,0,amountMinor}','"900719925474099301"'))$$,
  'large exact amount posts');
select is((select amount_minor::text from public.spend_events where amount_minor > 1000), '900719925474099301', 'large integer unchanged');
select is((select amount_minor from public.purchase_facts_v1 where amount_minor='900719925474099301'),
  '900719925474099301', 'exact reader returns large minor units as text');
select is((select pg_typeof(amount_minor)::text from public.purchase_facts_v1 limit 1), 'text', 'PostgREST cannot coerce exact reader amounts to JS numbers');

select lives_ok($$select public.post_purchase_evidence_v1(jsonb_set(pg_temp.purchase_input('split'),'{facts,0,allocations}',
  '[{"evidenceLineId":"a","amountMinor":"34","quantity":null,"orderLineId":null,"inventoryChangeId":null},
    {"evidenceLineId":"b","amountMinor":"33","quantity":null,"orderLineId":null,"inventoryChangeId":null},
    {"evidenceLineId":"c","amountMinor":"33","quantity":null,"orderLineId":null,"inventoryChangeId":null}]'))$$,
  '34/33/33 split conserves 100 exactly');
select throws_ok($$select public.post_purchase_evidence_v1(jsonb_set(pg_temp.purchase_input('quantity-overflow'),'{facts,0,allocations,0,quantity}','"1"'))$$,
  '22023','Allocation quantity exceeds known quantity','unknown quantity cannot acquire an inferred allocation');
select throws_ok($$select public.post_purchase_evidence_v1(jsonb_set(jsonb_set(pg_temp.purchase_input('zero-offset'),
  '{facts,0,money,amountMinor}','"0"'),'{facts,0,unallocatedMinor}','"-100"'))$$,
  '22023','Allocation sign differs from financial fact','zero fact cannot hide cancelling allocation amounts');

insert into purchase_test_receipts(input, receipt)
 select mapped, public.post_purchase_evidence_v1(mapped) from (
   select jsonb_set(jsonb_set(jsonb_set(jsonb_set(pg_temp.purchase_input('mapped'),'{facts,0,inventoryItemId}',to_jsonb(id)),
     '{facts,0,quantity}','"1.25"'),'{facts,0,unit}','"each"'),'{facts,0,mapping}',
     '{"supplier":"Vendor","listingId":"SKU-12","variant":"exact-variant","listingUnit":"case","trackingUnit":"each","numerator":"12","denominator":"1"}') mapped
   from purchase_test_items where organization_id=(select org_id from purchase_test_orgs where name='a')
 ) t;
select is((select conversion_numerator::text from public.verified_supplier_product_mappings), '12', 'verified listing conversion has evidence');
select is((select exact_quantity from public.spend_events where inventory_item_id is not null), '1.25', 'fractional quantity remains exact');
select is((select quantity_on_hand from public.inventory_items where id=(select id from purchase_test_items
  where organization_id=(select org_id from purchase_test_orgs where name='a'))), 20, 'verified mapping does not receive stock');
select throws_ok($$select public.post_purchase_evidence_v1(jsonb_set(jsonb_set(input,'{source,objectId}','"mapping-wrong-unit"'),
  '{facts,0,mapping,trackingUnit}','"kg"')) from purchase_test_receipts where input#>>'{source,objectId}'='mapped'$$,
  '22023','Verified exact listing and unit mapping required','incompatible stock unit is refused');
select lives_ok($$insert into public.spend_events(organization_id,amount,source)
  select org_id,18.5,'rec_accepted' from purchase_test_orgs where name='a'$$,
  'existing recommendation writer remains compatible');
select is((select amount::text from public.spend_events where source='rec_accepted'), '18.50', 'legacy money unchanged');
select throws_ok($$insert into public.spend_events select (jsonb_populate_record(null::public.spend_events,
  to_jsonb(s) || jsonb_build_object('id',gen_random_uuid()))).* from public.spend_events s where s.verification_state='verified' limit 1$$,
  '42501',null,'direct client insertion cannot forge a verified fact');

select test_set_auth_uid((select user_id from purchase_test_orgs where name='b'));
select is((select count(*) from public.purchase_evidence), 0::bigint, 'foreign tenant sees no private evidence');
select is((select count(*) from public.spend_events), 0::bigint, 'foreign tenant sees no spend facts');
select is((select count(*) from public.purchase_facts_v1), 0::bigint, 'exact reader preserves tenant RLS');
select is((select count(*) from public.purchase_source_claims), 0::bigint, 'foreign tenant sees no processing receipts');
select test_set_auth_uid((select user_id from purchase_test_orgs where name='staff'));
select is((select count(*) from public.purchase_evidence), 0::bigint, 'staff sees no private documents');
select throws_ok($$select public.post_purchase_evidence_v1(pg_temp.purchase_input('staff'))$$,
  '42501','Purchase confirmation permission required','staff cannot post');
reset role;
update public.role_capabilities set granted=false where role='owner' and capability='invoice.confirm';
select test_set_auth_uid((select user_id from purchase_test_orgs where name='a'));
select throws_ok($$select public.post_purchase_evidence_v1(pg_temp.purchase_input('no-capability'))$$,
  '42501','Purchase confirmation permission required','owner without capability cannot post');
select is((select count(*) from public.purchase_evidence), 0::bigint, 'revoked capability removes private document access');
reset role;
select * from finish();
rollback;
