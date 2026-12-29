begin;
\ir setup.sql
\ir fixtures/purchase-confirmation-input.sql
select no_plan();
create temp table metric_orgs as select 'a' name,* from test_make_org('metric-a') union all
 select 'b',* from test_make_org('metric-b') union all select 'golden',* from test_make_org('metric-golden') union all select 'scale',* from test_make_org('metric-scale');
grant select on metric_orgs to authenticated;
create temp table metric_results(name text primary key,receipt jsonb);
grant all on metric_results to authenticated;
create function pg_temp.metric_request(p_basis text default 'purchase_business_date') returns jsonb language sql as $$
 select jsonb_build_object('start','2025-02-01','end','2025-03-01','timezone','UTC','dateBasis',p_basis,
  'amountBasis','gross','currencyMode','group_original','pageSize',100,'cursor',null,'filters',jsonb_build_object(
  'roomIds',null,'buildingIds',null,'productIds',null,'supplier',null,'category',null,'buyerId',null,'buyerScope','all','currency',null))
$$;
create function pg_temp.metrics(p_request jsonb default pg_temp.metric_request()) returns jsonb language sql as $$
 select public.load_spend_metrics_v1(public.current_organization_id(),p_request)
$$;
create function pg_temp.metric_total(p_metrics jsonb,p_currency text default 'USD') returns text language sql as $$
 select b->>'amountMinor' from jsonb_array_elements(p_metrics->'buckets') b where b->>'dimension'='total' and b->>'currency'=p_currency
$$;
select ok(not has_function_privilege('anon','public.load_spend_metrics_v1(uuid,jsonb)','execute'),'anonymous cannot read purchasing metrics');
select ok(not has_function_privilege('authenticated','public.spend_metric_rows_v1(uuid,jsonb)','execute'),'private rows helper cannot bypass scope');
select ok(not has_function_privilege('service_role','public.load_spend_metrics_v1(uuid,jsonb)','execute'),'service role cannot impersonate report reader');
select test_set_auth_uid((select user_id from metric_orgs where name='a'));
select is(pg_temp.metrics()->'buckets','[]'::jsonb,'empty recorded facts do not invent a currency or money amount');
select is(pg_temp.metrics()#>>'{coverage,sourceCoverage}','unknown','empty local database is not proof of full source coverage');
select throws_ok($$select public.load_spend_metrics_v1((select org_id from metric_orgs where name='b'),pg_temp.metric_request())$$,
 '42501','forbidden: Spend scope unavailable','cross tenant org rejected');
select throws_ok($$select pg_temp.metrics(jsonb_set(pg_temp.metric_request(),'{timezone}','"Invalid/Zone"'))$$,
 '22023','invalid: Unsupported spend scope','invalid timezone rejected');
select throws_ok($$select pg_temp.metrics(jsonb_set(pg_temp.metric_request(),'{end}','"2025-02-01"'))$$,
 '22023','invalid: Spend window or page size','empty window rejected');
insert into metric_results values('purchase',public.post_purchase_evidence_v1(pg_temp.purchase_input('metric-purchase')));
select is(pg_temp.metric_total(pg_temp.metrics()),'100','verified purchase included once');
select is(public.post_purchase_evidence_v1(pg_temp.purchase_input('metric-purchase')),(select receipt from metric_results where name='purchase'),'original posting retry is identical');
select is(pg_temp.metric_total(pg_temp.metrics()),'100','duplicate posting does not multiply spend');
insert into metric_results values('credit',public.post_purchase_evidence_v1(
 jsonb_set(jsonb_set(jsonb_set(jsonb_set(jsonb_set(pg_temp.purchase_input('metric-credit'),'{facts,0,measureKind}','"supplier_credit"'),
 '{facts,0,money,amountMinor}','"-20"'),'{facts,0,allocations,0,amountMinor}','"-20"'),'{evidence,documentType}','"credit_note"'),
 '{facts,0,originalEventId}',(select receipt#>'{events,0,eventId}' from metric_results where name='purchase'))));
select is(pg_temp.metric_total(pg_temp.metrics()),'80','linked supplier credit reduces purchase spend once');
select is(pg_temp.metrics()#>>'{coverage,factCount}','2','purchase drilldown includes the credit fact');
select is(pg_temp.metric_total(pg_temp.metrics(jsonb_set(pg_temp.metric_request(),'{amountBasis}','"merchandise_net"'))),null::text,'unknown merchandise breakdown is not gross or zero');
select is(pg_temp.metrics()#>>'{facts,0,quantity}',null::text,'unknown quantity never becomes one');
select is(pg_temp.metric_total(pg_temp.metrics(jsonb_set(pg_temp.metric_request(),'{start}','"2025-02-28"'))),'80','start date inclusive');
select is(pg_temp.metrics(jsonb_set(pg_temp.metric_request(),'{end}','"2025-02-28"'))#>>'{coverage,factCount}','0','end date exclusive');
insert into metric_results values('page',pg_temp.metrics(jsonb_set(pg_temp.metric_request(),'{pageSize}','1')));
select is(jsonb_array_length((select receipt->'facts' from metric_results where name='page')),1,'drilldown bounded without truncating aggregate');
select is(pg_temp.metric_total((select receipt from metric_results where name='page')),'80','first page retains complete totals');
select is(jsonb_array_length(pg_temp.metrics(jsonb_set(pg_temp.metric_request(),'{cursor}',(select receipt->'next' from metric_results where name='page')))->'facts'),1,'next page provides remaining contribution');
insert into metric_results values('jpy',public.post_purchase_evidence_v1(jsonb_set(jsonb_set(pg_temp.purchase_input('metric-jpy'),'{facts,0,money,currency}','"JPY"'),'{facts,0,money,exponent}','0')));
select is(pg_temp.metric_total(pg_temp.metrics(),'JPY'),'100','JPY stays its own original-currency group');
select is(pg_temp.metric_total(pg_temp.metrics(),'USD'),'80','JPY is not converted or added to USD');
select throws_ok($$select pg_temp.metrics(jsonb_set(pg_temp.metric_request(),'{cursor}',(select receipt->'next' from metric_results where name='page')))$$,
 'PT409','snapshot_changed: Spend changed; restart the drilldown','concurrent membership change invalidates cursor without retryable serialization failure');
select is(pg_temp.metrics()#>>'{coverage,factCount}','3','reload after conflict reads the complete new snapshot');
select is(pg_temp.metric_total(pg_temp.metrics(),'USD'),'80','rejecting a stale cursor does not change the financial facts');
select is(pg_temp.metrics()#>>'{freshness,sourceSync}',null::text,'source synchronization watermark is not invented');
-- Source restrictions propagate through a linked financial lineage, including a credit.
reset role;
update public.purchase_evidence set own_analytics=false where claim_id=(select (receipt->>'claimId')::uuid from metric_results where name='credit');
select test_set_auth_uid((select user_id from metric_orgs where name='a'));
select is(pg_temp.metric_total(pg_temp.metrics(),'USD'),null::text,'restricted credit cannot leave a misleading unadjusted purchase total');
select is(pg_temp.metrics()#>>'{coverage,excludedFactCount}','2','excluded lineage is visible as missing coverage without leaking its amount');
select test_set_auth_uid((select user_id from metric_orgs where name='b'));
select is(pg_temp.metrics()#>>'{coverage,factCount}','0','second tenant cannot see first tenant facts');


-- Exercise the real P05 confirmation/link seams: documents are not extra spend.
reset role;
create temp table metric_invoices as with made as (
 insert into public.invoices(organization_id,vendor_name,invoice_date)
 select org_id,n,'2025-02-28' from metric_orgs cross join unnest(array['order','purchase','payment','receipt','credit','refund','cancel','unmatched']) n
 where name='golden' returning id,vendor_name) select id,vendor_name name from made;
grant select on metric_invoices to authenticated;
create temp table golden_results(name text primary key,input jsonb,receipt jsonb);
grant all on golden_results to authenticated;
select test_set_auth_uid((select user_id from metric_orgs where name='golden'));
insert into golden_results select 'order',i,public.confirm_purchase_invoice_v1(i) from
 (select pg_temp.confirm_input(id,'order_commitment','15000') i from metric_invoices where name='order') q;
insert into golden_results select 'purchase',i,public.confirm_purchase_invoice_v1(i) from (
 select jsonb_set(pg_temp.confirm_input(id),'{command,links}',jsonb_build_array(jsonb_build_object('sourceLineId','line-1',
 'targetEventId',(select receipt#>'{purchase,events,0,eventId}' from golden_results where name='order'),'amountMinor','10000'))) i
 from metric_invoices where name='purchase') q;
insert into golden_results select 'payment',i,public.confirm_purchase_invoice_v1(i) from (
 select jsonb_set(pg_temp.confirm_input(id,'cash_settlement','7000'),'{command,links}',jsonb_build_array(jsonb_build_object('sourceLineId','line-1',
 'targetEventId',(select receipt#>'{purchase,events,0,eventId}' from golden_results where name='purchase'),'amountMinor','7000'))) i
 from metric_invoices where name='payment') q;
insert into golden_results select 'receipt',i,public.confirm_purchase_invoice_v1(i) from (
 select jsonb_build_object('command',jsonb_build_object('version','purchase-confirmation-v1','action','link','invoiceId',id,
 'identity',(select input#>'{command,identity}' from golden_results where name='purchase'),
 'claimId',(select receipt#>'{purchase,claimId}' from golden_results where name='purchase'),'documentType','receipt',
 'lines',jsonb_build_array(jsonb_build_object('eventId',(select receipt#>'{purchase,events,0,eventId}' from golden_results where name='purchase'),
 'lineId','receipt-line','amountMinor','10000','quantity',null,'inventoryChangeId',null,'orderLineId',null))),
 'sourceHash',null,'expectedFilePath',null) i from metric_invoices where name='receipt') q;
select is(public.confirm_purchase_invoice_v1((select input from golden_results where name='receipt')),
 (select receipt from golden_results where name='receipt'),'receipt lost-response retry has no new money');
select is(pg_temp.metric_total(pg_temp.metrics()),'10000','invoice and receipt evidence count the purchase once');
select is(pg_temp.metric_total(pg_temp.metrics(pg_temp.metric_request('payment_settlement_at'))),'7000','payment stays a separate cash view');
select is(pg_temp.metric_total(pg_temp.metrics(pg_temp.metric_request('commitment_at'))),'5000','only residual order commitment remains after invoice allocation');
insert into golden_results select 'credit',i,public.confirm_purchase_invoice_v1(i) from (
 select jsonb_set(pg_temp.confirm_input(id,'supplier_credit','-2000'),'{command,purchase,facts,0,originalEventId}',
 (select receipt#>'{purchase,events,0,eventId}' from golden_results where name='purchase')) i from metric_invoices where name='credit') q;
insert into golden_results select 'refund',i,public.confirm_purchase_invoice_v1(i) from (
 select jsonb_set(jsonb_set(pg_temp.confirm_input(id,'cash_refund','-2000'),'{command,purchase,facts,0,originalEventId}',
 (select receipt#>'{purchase,events,0,eventId}' from golden_results where name='payment')),'{command,links}',jsonb_build_array(jsonb_build_object(
 'sourceLineId','line-1','targetEventId',(select receipt#>'{purchase,events,0,eventId}' from golden_results where name='purchase'),'amountMinor','-2000'))) i
 from metric_invoices where name='refund') q;
insert into golden_results select 'cancel',i,public.confirm_purchase_invoice_v1(i) from (
 select jsonb_set(pg_temp.confirm_input(id,'order_commitment','-3000'),'{command,purchase,facts,0,originalEventId}',
 (select receipt#>'{purchase,events,0,eventId}' from golden_results where name='order')) i from metric_invoices where name='cancel') q;
insert into golden_results select 'unmatched',i,public.confirm_purchase_invoice_v1(i) from
 (select pg_temp.confirm_input(id,'cash_settlement','1000') i from metric_invoices where name='unmatched') q;
select is(pg_temp.metric_total(pg_temp.metrics()),'8000','supplier credit reduces purchases, not cash and not fulfilled allocation');
select is(pg_temp.metric_total(pg_temp.metrics(pg_temp.metric_request('payment_settlement_at'))),'6000','paid less refunds includes separately visible unmatched outflow');
select is((select b->>'unmatchedMinor' from jsonb_array_elements(pg_temp.metrics(pg_temp.metric_request('payment_settlement_at'))->'buckets') b
 where b->>'dimension'='total'),'1000','unmatched cash is explicit');
select is(pg_temp.metric_total(pg_temp.metrics(pg_temp.metric_request('commitment_at'))),'2000','cancellation and invoice allocation reduce commitments, supplier credit does not reopen it');
select is(jsonb_array_length(pg_temp.metrics(pg_temp.metric_request('commitment_at'))#>'{facts,0,contributingFactIds}'),3,'commitment drilldown identifies order, cancellation and allocated invoice');
select is(pg_temp.metrics(pg_temp.metric_request('commitment_at'))#>>'{facts,0,unallocatedMinor}',null::text,'residual document allocation is not guessed from original order ratio');
select is((select count(*) from public.inventory_changes),0::bigint,'aggregation and financial confirmation never change stock');
-- Shared C01/P02 source rights propagate into values derived from another fact.
reset role;
update public.purchase_evidence set own_analytics=false where claim_id=(select (receipt#>>'{purchase,claimId}')::uuid from golden_results where name='credit');
select test_set_auth_uid((select user_id from metric_orgs where name='golden'));
select is(pg_temp.metric_total(pg_temp.metrics(pg_temp.metric_request('commitment_at'))),null::text,'restricted allocated purchase lineage makes residual unknown');

-- Exact products, original dates, tenant location/buyer authorization and unknown units.
reset role;
create temp table metric_products as with product as (
 insert into public.canonical_items(canonical_name,vertical,category,unit_of_measure) values('Exact cable A','other','consumable','each') returning id),
 building as (insert into public.locations(organization_id,name) select org_id,'Metric building' from metric_orgs where name='b' returning id,organization_id),
 room as (insert into public.rooms(organization_id,location_id,name) select organization_id,id,'Metric room' from building returning id,location_id,organization_id),
 item as (insert into public.inventory_items(organization_id,canonical_item_id,room_id,display_name,unit,quantity_on_hand)
 select r.organization_id,p.id,r.id,'Exact cable A','each',10 from room r cross join product p returning *)
 select i.id item_id,i.canonical_item_id product_id,i.room_id,r.location_id building_id from item i join room r on r.id=i.room_id;
grant select on metric_products to authenticated;
select test_set_auth_uid((select user_id from metric_orgs where name='b'));
insert into metric_results values('product',public.post_purchase_evidence_v1(jsonb_set(jsonb_set(jsonb_set(jsonb_set(jsonb_set(
 pg_temp.purchase_input('exact-product'),'{facts,0,inventoryItemId}',(select to_jsonb(item_id) from metric_products)),
 '{facts,0,vendorName}','"  ACME  "'),'{facts,0,category}','"Cables"'),'{buyerUserId}',(select to_jsonb(user_id) from metric_orgs where name='b')),
 '{occurredAt}','"2025-03-01T00:30:00Z"')));
select is(pg_temp.metric_total(pg_temp.metrics()),'100','purchase uses original business date even when evidence instant crosses day boundary');
select is(pg_temp.metric_total(pg_temp.metrics(jsonb_set(pg_temp.metric_request(),'{filters,productIds}',(select jsonb_build_array(product_id) from metric_products)))),'100','exact product dimension matches total');
select is(pg_temp.metric_total(pg_temp.metrics(jsonb_set(pg_temp.metric_request(),'{filters,roomIds}',(select jsonb_build_array(room_id) from metric_products)))),'100','authorized room matches current allocation');
select is(pg_temp.metric_total(pg_temp.metrics(jsonb_set(pg_temp.metric_request(),'{filters,buildingIds}',(select jsonb_build_array(building_id) from metric_products)))),'100','authorized building matches current allocation');
select is(pg_temp.metric_total(pg_temp.metrics(jsonb_set(pg_temp.metric_request(),'{filters,supplier}','"acme"'))),'100','supplier normalized without losing amount');
select is(pg_temp.metric_total(pg_temp.metrics(jsonb_set(pg_temp.metric_request(),'{filters,category}','"Cables"'))),'100','category scope matches exact facts');
select is(pg_temp.metric_total(pg_temp.metrics(jsonb_set(jsonb_set(pg_temp.metric_request(),'{filters,buyerScope}','"buyer"'),'{filters,buyerId}',(select to_jsonb(user_id) from metric_orgs where name='b')))),'100','explicit verified buyer matches');
select is(pg_temp.metrics(jsonb_set(pg_temp.metric_request(),'{filters,buyerScope}','"team"'))#>>'{coverage,factCount}','0','team unknown does not infer buyer');
select is(pg_temp.metrics(jsonb_set(pg_temp.metric_request(),'{filters,productIds}','[]'))#>>'{coverage,factCount}','0','empty explicit product set is not whole tenant');
select test_set_auth_uid((select user_id from metric_orgs where name='a'));
select throws_ok($$select pg_temp.metrics(jsonb_set(pg_temp.metric_request(),'{filters,roomIds}',(select jsonb_build_array(room_id) from metric_products)))$$,
 '42501','forbidden: Spend filter unavailable','foreign room filter rejected');
select throws_ok($$select pg_temp.metrics(jsonb_set(pg_temp.metric_request(),'{filters,buildingIds}',(select jsonb_build_array(building_id) from metric_products)))$$,
 '42501','forbidden: Spend filter unavailable','foreign building filter rejected');
select throws_ok($$select pg_temp.metrics(jsonb_set(pg_temp.metric_request(),'{filters,productIds}',(select jsonb_build_array(product_id) from metric_products)))$$,
 '42501','forbidden: Spend filter unavailable','foreign product filter rejected');
select throws_ok($$select pg_temp.metrics(jsonb_set(jsonb_set(pg_temp.metric_request(),'{filters,buyerScope}','"buyer"'),'{filters,buyerId}',(select to_jsonb(user_id) from metric_orgs where name='b')))$$,
 '42501','forbidden: Buyer unavailable','foreign buyer filter rejected');


select test_set_auth_uid((select user_id from metric_orgs where name='b'));
-- Merchandise basis derives only a verified breakdown; discounts remain signed.
insert into metric_results values('breakdown',public.post_purchase_evidence_v1(jsonb_set(jsonb_set(jsonb_set(jsonb_set(jsonb_set(jsonb_set(jsonb_set(
 pg_temp.purchase_input('net-basis'),'{facts,0,money,amountMinor}','"1100"'),'{facts,0,allocations,0,amountMinor}','"1100"'),
 '{facts,0,merchandiseMinor}','"1000"'),'{facts,0,adjustments}','[{"kind":"line_discount","amountMinor":"-50"},{"kind":"document_discount","amountMinor":"-50"},{"kind":"tax","amountMinor":"100"},{"kind":"shipping","amountMinor":"100"}]'),
 '{facts,0,money,currency}','"KWD"'),'{facts,0,money,exponent}','3'),'{facts,0,vendorName}','"Net supplier"')));
select is(pg_temp.metric_total(pg_temp.metrics(),'KWD'),'1100','three-decimal currency gross stays exact');
select is(pg_temp.metric_total(pg_temp.metrics(jsonb_set(pg_temp.metric_request(),'{amountBasis}','"merchandise_net"')),'KWD'),'900','merchandise net includes line and document discounts but excludes shipping and tax');
select is(pg_temp.metric_total(pg_temp.metrics(),'USD'),'100','another currency does not change USD');
-- Settlement dates are instants in the requested zone, never ingest dates.
insert into metric_results values('dst',public.post_purchase_evidence_v1(jsonb_set(jsonb_set(jsonb_set(jsonb_set(jsonb_set(
 pg_temp.purchase_input('settlement-dst'),'{facts,0,measureKind}','"cash_settlement"'),'{facts,0,amountBasis}','"cash"'),
 '{evidence,documentType}','"payment_statement"'),'{occurredAt}','"2025-03-09T07:30:00Z"'),'{businessDate}','"2025-03-08"')));
select is(pg_temp.metrics(pg_temp.metric_request('payment_settlement_at'))#>>'{coverage,factCount}','0','old business date cannot move a later cash instant into February');
select is(pg_temp.metric_total(pg_temp.metrics(jsonb_set(jsonb_set(jsonb_set(pg_temp.metric_request('payment_settlement_at'),'{start}','"2025-03-09"'),'{end}','"2025-03-10"'),'{timezone}','"America/New_York"'))),'100','DST short day includes the real 03:30 settlement instant');
select is(pg_temp.metrics(jsonb_set(jsonb_set(jsonb_set(pg_temp.metric_request('payment_settlement_at'),'{start}','"2025-03-09"'),'{end}','"2025-03-10"'),'{timezone}','"America/Los_Angeles"'))#>>'{coverage,factCount}','0','same instant is still the prior day in Los Angeles');
select is(pg_temp.metrics(jsonb_set(jsonb_set(jsonb_set(pg_temp.metric_request('payment_settlement_at'),'{start}','"2025-03-08"'),'{end}','"2025-03-09"'),'{timezone}','"America/Los_Angeles"'))#>>'{facts,0,datePrecision}','instant','settlement drilldown preserves instant precision');
-- Large exact values never round through floating point or numeric(38) aggregate casts.
insert into metric_results values('huge',public.post_purchase_evidence_v1(jsonb_set(jsonb_set(jsonb_set(jsonb_set(
 pg_temp.purchase_input('huge'),'{facts,0,money,amountMinor}','"99999999999999999999999999999999999999"'),
 '{facts,0,allocations,0,amountMinor}','"99999999999999999999999999999999999999"'),'{facts,0,money,currency}','"JPY"'),'{facts,0,money,exponent}','0')));
select is(pg_temp.metric_total(pg_temp.metrics(),'JPY'),'99999999999999999999999999999999999999','38-digit financial amount remains exact');

-- Scale fixture: a real P02 posting supplies the verified evidence envelope;
-- bulk-copy sanitized facts to exercise the reader independently of ingest cost.
select test_set_auth_uid((select user_id from metric_orgs where name='scale'));
insert into metric_results values('scale',public.post_purchase_evidence_v1(pg_temp.purchase_input('metric-scale')));
reset role;
insert into public.spend_events(organization_id,source,created_by,verification_state,measure_kind,amount_minor,currency,currency_exponent,
 amount_basis,business_date,evidence_version,claim_id,source_line_id,adjustments,item_name)
select o.org_id,'purchase_evidence',o.user_id,'verified','verified_purchase',101,'USD',2,'gross','2025-02-28',
 'restock-v2-binding-2026-10-25-draft.1',(select (receipt->>'claimId')::uuid from metric_results where name='scale'),
 'scale-'||n,'[]','Sanitized scale row' from metric_orgs o cross join generate_series(1,10500) n where o.name='scale';
insert into public.spend_evidence_allocations(organization_id,spend_event_id,evidence_id,evidence_line_id,amount_minor,allocation_basis)
select s.organization_id,s.id,(select (receipt->>'evidenceId')::uuid from metric_results where name='scale'),s.source_line_id,s.amount_minor,'document_line'
from public.spend_events s where s.organization_id=(select org_id from metric_orgs where name='scale') and source_line_id like 'scale-%';
-- Bulk fixtures are still uncommitted, so autovacuum cannot refresh their statistics.
-- Reproduce the normal post-import/restore planner state before measuring all pages.
analyze public.spend_events;
analyze public.purchase_source_claims;
analyze public.purchase_evidence;
analyze public.spend_evidence_allocations;
select test_set_auth_uid((select user_id from metric_orgs where name='scale'));
insert into metric_results values('scale-read',pg_temp.metrics());
select is((select receipt#>>'{coverage,factCount}' from metric_results where name='scale-read'),'10501','10k-plus rows are all counted');
select is(pg_temp.metric_total((select receipt from metric_results where name='scale-read')),'1060600','uncapped exact aggregate golden amount');
select is((select sum((b->>'knownMinor')::numeric)::text from metric_results,jsonb_array_elements(receipt->'buckets') b
 where name='scale-read' and b->>'dimension'='product'),'1060600','product dimensions reconcile to total, including unallocated product');
select is((select sum((b->>'factCount')::bigint)::text from metric_results,jsonb_array_elements(receipt->'buckets') b
 where name='scale-read' and b->>'dimension'='supplier'),'10501','supplier dimensions do not change population');

-- Traverse every database cursor. The same complete snapshot must reconcile on every page.
create function pg_temp.metric_all_pages() returns jsonb language plpgsql as $$
declare request jsonb:=jsonb_set(pg_temp.metric_request(),'{pageSize}','500'); page jsonb; all_rows jsonb:='[]'; fingerprint text;
begin loop
 page:=pg_temp.metrics(request);
 if fingerprint is not null and fingerprint<>page->>'fingerprint' then raise exception 'Snapshot changed'; end if;
 fingerprint:=page->>'fingerprint'; all_rows:=all_rows||(page->'facts');
 exit when page->>'next' is null;
 request:=jsonb_set(request,'{cursor}',page->'next');
 end loop; return all_rows; end $$;
insert into metric_results values('all-pages',pg_temp.metric_all_pages());
select is(jsonb_array_length((select receipt from metric_results where name='all-pages')),10501,'all 10k-plus contributions traverse the database cursor');
select is((select count(distinct f->>'id') from metric_results,jsonb_array_elements(receipt) f where name='all-pages'),10501::bigint,'cursor neither duplicates nor omits facts');
select is((select sum((f->>'amountMinor')::numeric)::text from metric_results,jsonb_array_elements(receipt) f where name='all-pages'),'1060600','complete drilldown reconciles to uncapped aggregate');

select * from finish();
rollback;
