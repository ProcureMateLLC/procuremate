begin;
\ir setup.sql
select no_plan();
create temp table compat_org as select * from test_make_org('invoice-review-compat');
select test_set_auth_uid((select user_id from compat_org));
create temp table compat_input as select jsonb_build_object(
 'id',gen_random_uuid(),'requestId',gen_random_uuid(),'revision',0,'action','create',
 'sourcePath','org/'||public.current_organization_id()||'/old-client.pdf','sourceHash',repeat('a',64),
 'document',jsonb_build_object('version','invoice-document-v2','authority','draft','lines','[]'::jsonb)) input;
create temp table compat_receipt as select public.write_invoice_capture_v1(input) receipt from compat_input;
select is((select receipt->>'state' from compat_receipt),'pending','legacy writer still creates an ordinary review');
select ok((select not (receipt ?| array['purpose','sourceKind','personalization']) from compat_receipt),'legacy write response preserves its strict key set');
select ok(not ((public.load_invoice_capture_v1((select (receipt->>'id')::uuid from compat_receipt))->'draft') ?| array['purpose','sourceKind','personalization']),
 'legacy read response preserves its strict key set');
select is(public.load_invoice_capture_v1((select (receipt->>'id')::uuid from compat_receipt))#>>'{draft,state}','pending','legacy reader still returns the actual saved review');
select is(public.write_invoice_capture_v2((select input from compat_input))-'purpose'-'sourceKind'-'personalization',
 (select receipt from compat_receipt),'v2 retry of a v1 write uses the same original receipt');
select is(public.load_invoice_capture_v2((select (receipt->>'id')::uuid from compat_receipt))#>>'{draft,purpose}',
 'financial_document','v2 reader supplies private metadata for the same review');
select is((select count(*) from public.invoice_capture_reviews),1::bigint,'version adapters share one persistent review');
select ok(not has_function_privilege('anon','public.load_invoice_capture_v2(uuid,uuid,text,uuid[])','execute')
 and not has_function_privilege('service_role','public.load_invoice_capture_v2(uuid,uuid,text,uuid[])','execute'),
 'v2 reader retains authenticated operator access only');
create temp table split_save as select jsonb_build_object(
 'id',receipt->>'id','requestId',gen_random_uuid(),'revision',(receipt->>'revision')::integer,
 'action','save','document',receipt->'document','checkedSource',false,'choices',jsonb_build_array(jsonb_build_object(
  'lineId','1','inventoryItemId',null,'numerator','','denominator','',
  'refundUnallocatedAmount','7.66','refundAllocations',jsonb_build_array(jsonb_build_object('targetEventId',gen_random_uuid(),'amount','12.34'))))) input
 from compat_receipt;
create temp table split_receipt as select public.write_invoice_capture_v2(input) receipt from split_save;
select is((select receipt#>>'{choices,0,refundAllocations,0,amount}' from split_receipt),'12.34','v2 saves the exact explicit refund allocation');
select ok(not ((public.load_invoice_capture_v1((select (receipt->>'id')::uuid from compat_receipt))#>'{draft,choices,0}') ? 'refundAllocations'),
 'legacy reader omits the new private choice field');
select is(public.load_invoice_capture_v2((select (receipt->>'id')::uuid from compat_receipt))#>>'{draft,choices,0,refundAllocations,0,amount}',
 '12.34','v2 reloads the same actual choice');
select is(public.load_invoice_capture_v2((select (receipt->>'id')::uuid from compat_receipt))#>>'{draft,choices,0,refundUnallocatedAmount}',
 '7.66','v2 reloads the exact unallocated refund choice');
select ok(not ((public.load_invoice_capture_v1((select (receipt->>'id')::uuid from compat_receipt))#>'{draft,choices,0}') ? 'refundUnallocatedAmount'),
 'legacy reader omits private unallocated refund metadata');
select ok(not (((select public.write_invoice_capture_v1(input) from split_save)#>'{choices,0}') ? 'refundUnallocatedAmount'),
 'legacy write retry omits private unallocated refund metadata');
select ok(not (((select public.write_invoice_capture_v1(input) from split_save)#>'{choices,0}') ? 'refundAllocations'),
 'legacy write retry strips the new private field from the committed receipt');
select is((select public.write_invoice_capture_v2(input) from split_save),(select receipt from split_receipt),
 'v2 retry still returns the exact committed choice and revision');
reset role;
select is((select count(*) from public.invoice_capture_write_receipts where review_id=(select (receipt->>'id')::uuid from compat_receipt)),2::bigint,'compatibility wrappers do not post additional writes');
select * from finish();
rollback;
