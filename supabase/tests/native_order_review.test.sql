begin;
\ir setup.sql
\ir fixtures/purchase-confirmation-input.sql
select no_plan();
create temp table order_orgs as select 'a' label,* from test_make_org('native-order-a') union all
 select 'b',* from test_make_org('native-order-b') union all select 'staff',* from test_make_org('native-order-staff');
update public.users set role='staff',organization_id=(select org_id from order_orgs where label='a') where id=(select user_id from order_orgs where label='staff');
create temp table order_results(label text primary key,id uuid,input jsonb,receipt jsonb);
grant select on order_orgs to authenticated;
grant all on order_results to authenticated;
create function pg_temp.order_create(p_id uuid,p_type text default 'unknown',p_reference text default 'ORDER-1') returns jsonb language sql as $$
 select jsonb_build_object('action','create','id',p_id,'requestId',gen_random_uuid(),'revision',0,
  'sourcePath','org/'||public.current_organization_id()||'/'||p_id||'.pdf','sourceHash',encode(extensions.digest(p_id::text,'sha256'),'hex'),
  'document',jsonb_build_object('version','invoice-document-v2','authority','draft','document_type',p_type,'vendor_name','Fixture Supply',
   'invoice_date','2025-02-28','invoice_number',p_reference,'currency','USD','currency_exponent',2,
   'amounts',jsonb_build_object('gross','100.00'),'lines',jsonb_build_array(jsonb_build_object('id','line-1','amount','100.00'))))
$$;
create function pg_temp.order_confirm(p_id uuid,p_purpose text default 'order_confirmation',p_kind text default 'order_commitment',p_reference text default 'ORDER-1') returns jsonb language sql as $$
 select jsonb_build_object('action','confirm','id',p_id,'requestId',gen_random_uuid(),'revision',1,
  'document',(select document from public.invoice_capture_reviews where id=p_id),'choices','[]'::jsonb,'checkedSource',true,
  'purpose',p_purpose,'linkClaimId',null,'sourceHash',encode(extensions.digest(p_id::text,'sha256'),'hex'),
  'confirmation',jsonb_set(pg_temp.confirm_input(p_id,p_kind)->'command','{identity,reference}',to_jsonb(p_reference)))
$$;
select ok(not has_function_privilege('service_role','public.write_invoice_capture_v2(jsonb)','execute'),'privileged worker cannot confirm an order');
select ok(not has_function_privilege('authenticated','public.gmail_stage_review_v1(uuid,uuid,uuid,uuid,jsonb)','execute'),'operator cannot manufacture a native source claim');
select test_set_auth_uid((select user_id from order_orgs where label='a'));
insert into order_results select 'order',id,null,public.write_invoice_capture_v2(pg_temp.order_create(id)) from (select gen_random_uuid() id) q;
select is((select receipt->>'purpose' from order_results where label='order'),'financial_document','legacy upload defaults to financial review, never implicit order authority');
select is(public.load_invoice_capture_v2((select id from order_results where label='order'))#>'{draft,sourceKind}','null'::jsonb,'ordinary upload does not claim a Gmail classification');
update order_results set input=pg_temp.order_confirm(id) where label='order';
select throws_ok($$select public.write_invoice_capture_v2(jsonb_set(input,'{checkedSource}','false')) from order_results where label='order'$$,'22023','invalid: Review the original document before confirming','classification cannot replace the explicit source check');
select throws_ok($$select public.write_invoice_capture_v2(jsonb_set(input,'{confirmation,purchase,facts,0,measureKind}','"verified_purchase"')) from order_results where label='order'$$,'22023','invalid: Explicit financial document and payment evidence required','direct RPC cannot turn an order purpose into purchased spend');
select throws_ok($$select public.write_invoice_capture_v2(jsonb_set(input,'{purpose}','"shipment"')) from order_results where label='order'$$,'22023','invalid: Shipment linking requires checked source evidence without a financial command','a shipment cannot post financial or physical effects');
select throws_ok($$select public.write_invoice_capture_v2(jsonb_set(input,'{purpose}','"cancellation"')) from order_results where label='order'$$,'22023','invalid: Cancellation requires a negative amount linked to its original order','cancellation cannot silently reverse a purchase or receive stock');
select throws_ok($$select public.write_invoice_capture_v2(jsonb_set(input,'{document,document_type}','"statement"')) from order_results where label='order'$$,'22023','invalid: Explicit financial document and payment evidence required','order purpose cannot conceal a payment statement');
select is((select state from public.invoice_capture_reviews where id=(select id from order_results where label='order')),'pending','rejected commands preserve the review');
select is((select count(*) from public.spend_events),0::bigint,'rejected commands leave no financial facts');
update order_results set receipt=public.write_invoice_capture_v2(input) where label='order';
select is((select receipt->>'state' from order_results where label='order'),'confirmed','native order confirmation posts an actual commitment');
select is(public.load_invoice_capture_v2((select id from order_results where label='order'))#>>'{draft,purpose}','order_confirmation','purpose persists through reload');
select is(public.write_invoice_capture_v2((select input from order_results where label='order')),(select receipt from order_results where label='order'),'lost response replays the exact receipt');
select is((select count(*) from public.spend_events where measure_kind='order_commitment'),1::bigint,'one order effect survives retry');
select is((select count(*) from public.spend_events where measure_kind in ('verified_purchase','cash_settlement','cash_refund')),0::bigint,'order creates neither purchased spend nor payment');
select is((select count(*) from public.inventory_changes),0::bigint,'order never changes stock');
select is((select count(*) from public.invoices where paid_at is not null),0::bigint,'order never claims payment evidence');
select is((select match_identity->>'reference' from public.purchase_source_claims where id=(select (receipt#>>'{result,purchase,claimId}')::uuid from order_results where label='order')),'ORDER-1','recorded order retains its real matching reference');
insert into order_results select 'copy',id,null,public.write_invoice_capture_v2(pg_temp.order_create(id)) from (select gen_random_uuid() id) q;
update order_results set input=pg_temp.order_confirm(id) where label='copy';
update order_results set receipt=public.write_invoice_capture_v2(input) where label='copy';
select is((select receipt->>'state' from order_results where label='copy'),'needs_review','another order document requires an explicit link or separate-order decision');
select is(jsonb_array_length((select receipt#>'{result,candidates}' from order_results where label='copy')),1,'candidate is the actual recorded order');
update order_results set input=jsonb_set(jsonb_set(input,'{revision}','2'),'{requestId}',to_jsonb(gen_random_uuid())) ||
 jsonb_build_object('linkClaimId',(select receipt#>'{result,purchase,claimId}' from order_results where label='order')) where label='copy';
update order_results set receipt=public.write_invoice_capture_v2(input) where label='copy';
select is((select receipt->>'state' from order_results where label='copy'),'linked','explicit duplicate link retains evidence without another commitment');
select is((select count(*) from public.spend_events where measure_kind='order_commitment'),1::bigint,'duplicate order evidence counts only once');
insert into order_results select 'invoice',id,null,public.write_invoice_capture_v2(pg_temp.order_create(id,'invoice')) from (select gen_random_uuid() id) q;
update order_results set input=pg_temp.order_confirm(id,'financial_document','verified_purchase') where label='invoice';
select throws_ok($$select public.write_invoice_capture_v2(input || jsonb_build_object('linkClaimId',(select receipt#>'{result,purchase,claimId}' from order_results where label='order'))) from order_results where label='invoice'$$,'22023','invalid: Choose an original fact of the same financial kind','an invoice cannot be linked to an order as duplicate purchase evidence');
update order_results set receipt=public.write_invoice_capture_v2(input-'purpose') where label='invoice';
select is((select receipt->>'state' from order_results where label='invoice'),'confirmed','legacy invoice request records a purchase even when its order identity matches');
select is((select count(*) from public.spend_events where measure_kind='verified_purchase'),1::bigint,'invoice and order remain distinct measures');
insert into order_results select 'separate',id,null,public.write_invoice_capture_v2(pg_temp.order_create(id)) from (select gen_random_uuid() id) q;
update order_results set input=jsonb_set(pg_temp.order_confirm(id),'{confirmation,distinctPurchase}','true') where label='separate';
update order_results set receipt=public.write_invoice_capture_v2(input) where label='separate';
select is((select receipt->>'state' from order_results where label='separate'),'confirmed','explicit separate order remains possible without automatic merging');
select is((select count(*) from public.spend_events where measure_kind='order_commitment'),2::bigint,'only the explicitly separate order adds another commitment');
insert into order_results select 'notice',id,null,public.write_invoice_capture_v2(pg_temp.order_create(id)) from (select gen_random_uuid() id) q;
update order_results set input=(pg_temp.order_confirm(id,'shipment')-'confirmation'-'sourceHash'-'linkClaimId') || jsonb_build_object('action','save','checkedSource',false) where label='notice';
update order_results set receipt=public.write_invoice_capture_v2(input) where label='notice';
select is(public.load_invoice_capture_v2((select id from order_results where label='notice'))#>>'{draft,purpose}','shipment','unfinished shipment evidence can be saved for reconciliation');
select is((select state from public.invoice_capture_reviews where id=(select id from order_results where label='notice')),'pending','saved notice stays unfinished');
-- Existing financial cancellation intake must not be mistaken for the positive
-- order merely because its reference is the same. UI notice reconciliation is separate.
reset role;
with made as (insert into public.invoices(organization_id,vendor_name,invoice_date)
 values((select org_id from order_orgs where label='a'),'Fixture Supply','2025-02-28') returning id)
 insert into order_results(label,id) select 'financial-cancel',id from made;
select test_set_auth_uid((select user_id from order_orgs where label='a'));
update order_results set input=jsonb_set(jsonb_set(pg_temp.confirm_input(id,'order_commitment','-3000'),
 '{command,identity,reference}','"ORDER-1"'),'{command,purchase,facts,0,originalEventId}',
 (select receipt#>'{result,purchase,events,0,eventId}' from order_results where label='order')) where label='financial-cancel';
update order_results set receipt=public.confirm_purchase_invoice_v1(input) where label='financial-cancel';
select is((select receipt->>'state' from order_results where label='financial-cancel'),'confirmed','negative order amendment is distinct from positive original with the same reference');
select is(public.confirm_purchase_invoice_v1((select input from order_results where label='financial-cancel')),
 (select receipt from order_results where label='financial-cancel'),'cancellation retry returns its durable receipt');
select is((select amount_minor::text from public.spend_events where id=(select (receipt#>>'{purchase,events,0,eventId}')::uuid from order_results where label='financial-cancel')),'-3000','actual cancellation remains an original-linked commitment amendment');
select test_set_auth_uid((select user_id from order_orgs where label='b'));
select throws_ok($$select public.load_invoice_capture_v2((select id from order_results where label='order'))$$,'42501','forbidden: Review unavailable','other tenant cannot load the reviewed order');
select throws_ok($$select public.write_invoice_capture_v2(input) from order_results where label='notice'$$,'42501','forbidden: Review unavailable','other tenant cannot replay another organization decision');
select test_set_auth_uid((select user_id from order_orgs where label='staff'));
select throws_ok($$select public.write_invoice_capture_v2(input) from order_results where label='notice'$$,'42501','forbidden: Purchase review permission required','staff cannot turn source evidence into order commitments');
reset role;
select * from finish();
rollback;
