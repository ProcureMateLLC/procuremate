begin;
\ir setup.sql
\ir fixtures/purchasing-evidence-input.sql
select no_plan();
create temp table ship_orgs as select 'a' label,* from test_make_org('shipment-a') union all
 select 'b',* from test_make_org('shipment-b') union all select 'staff',* from test_make_org('shipment-staff');
update public.users set role='staff',organization_id=(select org_id from ship_orgs where label='a') where id=(select user_id from ship_orgs where label='staff');
create temp table ship_results(label text primary key,id uuid,input jsonb,receipt jsonb);
grant select on ship_orgs to authenticated;
grant all on ship_results to authenticated;
create function pg_temp.ship_create(p_id uuid) returns jsonb language sql as $$
 select jsonb_build_object('action','create','id',p_id,'requestId',gen_random_uuid(),'revision',0,
  'sourcePath','org/'||public.current_organization_id()||'/'||p_id||'.pdf','sourceHash',encode(extensions.digest(p_id::text,'sha256'),'hex'),
  'document',jsonb_build_object('version','invoice-document-v2','authority','draft','document_type','unknown','vendor_name','Fixture Supply',
   'invoice_date',null,'currency',null,'currency_exponent',null,'amounts',jsonb_build_object('gross',null),
   'lines',jsonb_build_array(jsonb_build_object('id','line-1','amount',null,'quantity',null)),
   'unsupported_fields','[]'::jsonb,'completeness',jsonb_build_object('all_lines_visible',true,'page_count',1,'pages_read',1,'declared_line_count',1,'input_truncated',false)))
$$;
create function pg_temp.ship_confirm(p_id uuid,p_original uuid) returns jsonb language sql as $$
 select jsonb_build_object('action','confirm','id',p_id,'requestId',gen_random_uuid(),'revision',1,'purpose','shipment',
  'document',(select document from public.invoice_capture_reviews where id=p_id),'checkedSource',true,
  'sourceHash',encode(extensions.digest(p_id::text,'sha256'),'hex'),'linkClaimId',null,
  'choices',jsonb_build_array(jsonb_build_object('lineId','line-1','inventoryItemId',null,'numerator','','denominator','','financialEventId',p_original)))
$$;
select ok(not has_function_privilege('service_role','public.write_invoice_capture_v2(jsonb)','execute'),'worker cannot link a shipment as the operator');
select test_set_auth_uid((select user_id from ship_orgs where label='a'));
insert into ship_results(label,id,receipt) select 'order',gen_random_uuid(),public.post_purchase_evidence_v1(jsonb_set(jsonb_set(jsonb_set(pg_temp.purchase_input('ship-order'),'{facts,0,measureKind}','"order_commitment"'),'{facts,0,vendorName}','"Fixture Supply"'),'{evidence,documentType}','"other"'));
insert into ship_results(label,id,receipt) select 'purchase',gen_random_uuid(),public.post_purchase_evidence_v1(jsonb_set(pg_temp.purchase_input('ship-purchase'),'{facts,0,vendorName}','"Fixture Supply"'));
insert into ship_results select 'notice',id,null,public.write_invoice_capture_v2(pg_temp.ship_create(id)) from (select gen_random_uuid() id) q;
update ship_results set input=pg_temp.ship_confirm(id,(select (receipt#>>'{events,0,eventId}')::uuid from ship_results where label='order')) where label='notice';
select throws_ok($$select public.write_invoice_capture_v2(jsonb_set(input,'{checkedSource}','false')) from ship_results where label='notice'$$,'22023','invalid: Shipment linking requires checked source evidence without a financial command','classification alone is not operator authority');
select throws_ok($$select public.write_invoice_capture_v2(input || jsonb_build_object('confirmation',jsonb_build_object('action','post'))) from ship_results where label='notice'$$,'22023','invalid: Shipment linking requires checked source evidence without a financial command','shipment purpose cannot conceal a financial instruction');
select throws_ok($$select public.write_invoice_capture_v2(input) from ship_results where label='notice'$$,'42501','forbidden: Retained shipment source unavailable','direct API cannot link a missing retained source');
select is((select state from public.invoice_capture_reviews where id=(select id from ship_results where label='notice')),'pending','failed shipment link remains pending');
reset role;
insert into storage.objects(bucket_id,name) select 'invoices',receipt->>'sourcePath' from ship_results where label='notice';
select test_set_auth_uid((select user_id from ship_orgs where label='a'));
select throws_ok($$select public.write_invoice_capture_v2(jsonb_set(input,'{choices,0,financialEventId}',(select receipt#>'{events,0,eventId}' from ship_results where label='purchase'))) from ship_results where label='notice'$$,'22023','invalid: Match the shipment to a compatible original order','a purchase cannot be substituted for the original order');
select throws_ok($$select public.write_invoice_capture_v2(jsonb_set(input,'{choices,0,financialEventId}',to_jsonb(gen_random_uuid()))) from ship_results where label='notice'$$,'42501','forbidden: Original shipment order unavailable','missing/foreign original is unavailable');
select throws_ok($$select public.write_invoice_capture_v2(jsonb_set(input,'{document,vendor_name}','"Other supplier"')) from ship_results where label='notice'$$,'22023','invalid: Match the shipment to a compatible original order','supplier mismatch does not silently link');
select throws_ok($$select public.write_invoice_capture_v2(jsonb_set(input,'{document,currency}','"EUR"')) from ship_results where label='notice'$$,'22023','invalid: Match the shipment to a compatible original order','known conflicting currency cannot match');
select throws_ok($$select public.write_invoice_capture_v2(jsonb_set(input,'{document,completeness,pages_read}','0')) from ship_results where label='notice'$$,'22023','invalid: Check supplier, all shipment pages and each order match','incomplete source remains unresolved');
select throws_ok($$select public.write_invoice_capture_v2(jsonb_set(input,'{choices,0,orderAmount}','"1.00"')) from ship_results where label='notice'$$,'22023','invalid: Shipment lines require unique order references without financial allocations','shipment cannot allocate financial value');
select throws_ok($$select public.write_invoice_capture_v2(jsonb_set(input,'{sourceHash}',to_jsonb(repeat('0',64)))) from ship_results where label='notice'$$,'22023','invalid: Shipment linking requires checked source evidence without a financial command','changed source hash cannot link');
update ship_results set receipt=public.write_invoice_capture_v2(input) where label='notice';
select is((select receipt->>'state' from ship_results where label='notice'),'linked','checked shipment evidence is linked to the real order');
select is((select receipt#>>'{result,kind}' from ship_results where label='notice'),'shipment_evidence','receipt labels its nonfinancial meaning');
select is((select receipt#>'{result,orderEvents,0,eventId}' from ship_results where label='notice'),(select receipt#>'{events,0,eventId}' from ship_results where label='order'),'durable receipt names the actual original order');
select is(public.write_invoice_capture_v2((select input from ship_results where label='notice')),(select receipt from ship_results where label='notice'),'lost committed response replays exact association');
select is(public.load_invoice_capture_v2((select id from ship_results where label='notice'))#>'{draft,result}',(select receipt->'result' from ship_results where label='notice'),'reopen retains original order association');
select is((select receipt#>'{document,amounts,gross}' from ship_results where label='notice'),'null'::jsonb,'unknown money stays unknown');
select is((select receipt#>'{document,invoice_date}' from ship_results where label='notice'),'null'::jsonb,'unknown date is not filled from an order or ingestion');
select is((select count(*) from public.invoices),0::bigint,'shipment does not manufacture a dated financial invoice');
select is((select count(*) from public.spend_events),2::bigint,'shipment adds no financial fact');
select is((select count(*) from public.purchase_evidence),2::bigint,'shipment does not invent financial supporting evidence');
select is((select count(*) from public.inventory_changes),0::bigint,'shipment adds no physical stock');
select throws_ok($$select public.write_invoice_capture_v2(input || jsonb_build_object('requestId',gen_random_uuid())) from ship_results where label='notice'$$,'23505','conflict: Review changed; reload before saving','new stale command cannot replace a terminal association');
select test_set_auth_uid((select user_id from ship_orgs where label='b'));
select throws_ok($$select public.write_invoice_capture_v2(input) from ship_results where label='notice'$$,'42501','forbidden: Review unavailable','other tenant cannot replay or inspect the linked receipt');
select test_set_auth_uid((select user_id from ship_orgs where label='staff'));
select throws_ok($$select public.write_invoice_capture_v2(input) from ship_results where label='notice'$$,'42501','forbidden: Purchase review permission required','staff cannot turn a notice into a reviewed link');
reset role;
select is((select count(*) from public.invoice_capture_write_receipts where review_id=(select id from ship_results where label='notice')),2::bigint,'create and link receipts commit once, failed attempts do not');
select * from finish();
rollback;
