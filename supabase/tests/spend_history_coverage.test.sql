begin;
\ir setup.sql
\ir fixtures/purchase-confirmation-input.sql
select no_plan();
create temp table coverage_orgs as select 'a' name,* from test_make_org('coverage-a')
 union all select 'b',* from test_make_org('coverage-b');
create temp table coverage_invoices as with made as (
 insert into public.invoices(organization_id,vendor_name,invoice_date)
 select org_id,n,'2025-02-28'::date
 from coverage_orgs cross join unnest(array['pending','second-pending','confirmed','rejected']) n
 where name='a' returning id,vendor_name) select id,vendor_name name from made;
insert into public.invoices(organization_id,vendor_name,invoice_date)
 select org_id,'Foreign invoice','2025-02-28' from coverage_orgs where name='b';
insert into public.spend_events(organization_id,source,amount,unit_price,quantity,item_name)
 select org_id,'rec_accepted',2.99,2.99,null,'unverified price only' from coverage_orgs;
insert into public.retailer_orders(organization_id,provider,retailer,idempotency_key,ship_to,max_price_cents,status)
 select org_id,'zinc','amazon','coverage-order-'||name,'{}',50000,'placing' from coverage_orgs;
grant select on coverage_orgs,coverage_invoices to authenticated;
select test_set_auth_uid((select user_id from coverage_orgs where name='a'));
select public.confirm_purchase_invoice_v1(jsonb_set(pg_temp.confirm_input(id),'{command,distinctPurchase}','true'))
 from coverage_invoices where name in ('confirmed','rejected');
reset role;
update public.invoice_purchase_reviews set state='rejected'
 where invoice_id=(select id from coverage_invoices where name='rejected');
create function pg_temp.coverage_report() returns jsonb language sql as $$
 select public.load_spend_metrics_v1(public.current_organization_id(),
 '{"start":"2025-02-01","end":"2025-03-01","timezone":"UTC","dateBasis":"purchase_business_date","amountBasis":"gross","currencyMode":"group_original","pageSize":500,"cursor":null,"filters":{"roomIds":null,"buildingIds":null,"productIds":null,"supplier":null,"category":null,"buyerId":null,"buyerScope":"all","currency":null}}'::jsonb);
$$;
-- Exercise the authenticated report, not a parallel classification implementation.
select test_set_auth_uid((select user_id from coverage_orgs where name='a'));
select is(pg_temp.coverage_report()#>>'{coverage,unverifiedOrganizationCount}','4','only pending invoices, legacy price and unresolved order count as unverified');
select is(pg_temp.coverage_report()#>>'{coverage,unverifiedUnknownDateCount}','1','legacy price retains its unknown transaction date');
select is(pg_temp.coverage_report()#>>'{coverage,factCount}','2','history classifications do not remove posted purchase facts');
select is(pg_temp.coverage_report()#>>'{coverage,sourceCoverage}','unknown','pending coverage never certifies all-company spending');
select is(public.load_purchase_history_v1(null,null,100)#>>'{summary,totalCount}','8','existing history interface still returns every source');
select ok(not has_function_privilege('anon','public.purchase_history_sources_v1(boolean)','execute'),'anonymous cannot call filtered history');
select ok(not has_function_privilege('authenticated','public.purchase_history_sources_v1(boolean)','execute'),'direct clients cannot call filtered history');
select ok(not has_function_privilege('service_role','public.purchase_history_sources_v1(boolean)','execute'),'workers cannot impersonate a history reader');
select throws_ok($$select * from public.purchase_history_sources_v1(true)$$,'42501','permission denied for function purchase_history_sources_v1','direct filtered call is denied');
reset role;
select results_eq(
 $$select * from public.purchase_history_sources_v1(true) order by source_key$$,
 $$select * from public.purchase_history_sources_v1() where value->>'classification' in ('unverified_intent','needs_review','pending') order by source_key$$,
 'filtered history retains the same source keys, fingerprints and payloads');
-- Confirmed-but-replaced evidence must return to review, not disappear in the fast path.
update public.invoices set file_url='coverage/replaced.pdf' where id=(select id from coverage_invoices where name='confirmed');
select test_set_auth_uid((select user_id from coverage_orgs where name='a'));
select is(pg_temp.coverage_report()#>>'{coverage,unverifiedOrganizationCount}','5','changed confirmed file returns to missing coverage');
select is(pg_temp.coverage_report()#>>'{coverage,unverifiedUnknownDateCount}','1','changed dated file does not invent an unknown date');
reset role;
select results_eq(
 $$select * from public.purchase_history_sources_v1(true) order by source_key$$,
 $$select * from public.purchase_history_sources_v1() where value->>'classification' in ('unverified_intent','needs_review','pending') order by source_key$$,
 'changed evidence keeps exact filtered/full classifier parity');
select test_set_auth_uid((select user_id from coverage_orgs where name='b'));
select is(pg_temp.coverage_report()#>>'{coverage,unverifiedOrganizationCount}','3','second tenant sees only its own invoice, order and legacy price');
select is(pg_temp.coverage_report()#>>'{coverage,unverifiedUnknownDateCount}','1','foreign dated history cannot change unknown-date coverage');
select is(pg_temp.coverage_report()#>>'{coverage,factCount}','0','second tenant cannot see first tenant purchases');
select is((select count(*) from public.inventory_changes),0::bigint,'history and reporting never change stock');
select * from finish();
rollback;
