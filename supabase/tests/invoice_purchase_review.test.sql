begin;
\ir setup.sql
-- The bare-Postgres harness supplies only Storage tables. Mirror Supabase's
-- managed schema grants/RLS inside this rolled-back test transaction.
alter table storage.objects enable row level security;
grant usage on schema storage to authenticated;
grant select, insert, update, delete on storage.objects to authenticated;
\ir fixtures/purchase-confirmation-input.sql
select no_plan();
create temp table capture_orgs as select 'a' name,* from test_make_org('capture-a') union all
 select 'b',* from test_make_org('capture-b') union all select 'staff',* from test_make_org('capture-staff');
update public.users set role='staff',organization_id=(select org_id from capture_orgs where name='a') where id=(select user_id from capture_orgs where name='staff');
create temp table capture_inputs(name text primary key,input jsonb,receipt jsonb);
grant select on capture_orgs to authenticated;
grant all on capture_inputs to authenticated;
create function pg_temp.capture_document() returns jsonb language sql as $$
select '{"version":"invoice-document-v2","authority":"draft","document_type":"invoice","vendor_name":"Fixture Supply","invoice_date":"2025-02-28","invoice_number":"INV-1","currency":"USD","currency_exponent":2,
 "amounts":{"subtotal":"100.00","gross":"100.00","paid_amount":null,"balance_due":null},"adjustments":[],
 "lines":[{"id":"line-1","description":"Cable variant unknown","quantity":null,"unit":null,"unit_price":null,"amount":"100.00","adjustments":[],"product":{"sku":null,"brand":null,"variant":null}}],
 "completeness":{"all_lines_visible":true,"page_count":1,"pages_read":1,"declared_line_count":1,"input_truncated":false},"unsupported_fields":[],
 "trust":{"arithmetic":"insufficient","completeness":"complete","product_identity":"unverified","requires_review":true,"issues":[]}}'::jsonb
$$;
create function pg_temp.capture_create(p_id uuid) returns jsonb language sql as $$
 select jsonb_build_object('id',p_id,'requestId',p_id,'revision',0,'action','create','document',pg_temp.capture_document(),
  'sourcePath','org/'||public.current_organization_id()::text||'/'||p_id::text||'.pdf','sourceHash',encode(extensions.digest(p_id::text,'sha256'),'hex'))
$$;
create function pg_temp.capture_confirm(p_id uuid,p_revision integer default 1) returns jsonb language sql as $$
 select jsonb_build_object('id',p_id,'requestId',gen_random_uuid(),'revision',p_revision,'action','confirm','document',pg_temp.capture_document(),
  'choices','[]'::jsonb,'checkedSource',true,'linkClaimId',null,'sourceHash',encode(extensions.digest(p_id::text,'sha256'),'hex'),
  'confirmation',pg_temp.confirm_input(p_id)->'command')
$$;
select ok(not has_table_privilege('authenticated','public.invoice_capture_reviews','insert'),'drafts cannot bypass command authorization');
select ok(not has_table_privilege('authenticated','public.invoice_capture_write_receipts','select'),'write receipt internals are private');
select ok(not has_function_privilege('anon','public.write_invoice_capture_v1(jsonb)','execute'),'anonymous cannot write drafts');
select ok(not has_function_privilege('service_role','public.write_invoice_capture_v1(jsonb)','execute'),'service role cannot impersonate purchase operator');
select ok(not has_function_privilege('authenticated','public.invoice_capture_json_v1(public.invoice_capture_reviews)','execute'),'private draft serializer');
select ok(not has_function_privilege('authenticated','public.invoice_capture_source_protected_v1(uuid,text)','execute'),'browsers cannot probe private source registration');
select test_set_auth_uid((select user_id from capture_orgs where name='a'));
insert into capture_inputs select 'first',i,public.write_invoice_capture_v1(i) from (select pg_temp.capture_create('65700000-0000-4000-8000-000000000001') i) q;
select is((select receipt->>'state' from capture_inputs where name='first'),'pending','upload saves pending review only');
select is((select count(*) from public.invoices),0::bigint,'upload does not create a legacy dated invoice');
select is((select count(*) from public.spend_events),0::bigint,'upload creates no verified spend');
select is(public.write_invoice_capture_v1((select input from capture_inputs where name='first')),(select receipt from capture_inputs where name='first'),'same create retry returns original draft');
select throws_ok($$select public.write_invoice_capture_v1(jsonb_set(input,'{document,invoice_number}','"CHANGED"')) from capture_inputs where name='first'$$,'23505','conflict: Retry input changed','same key cannot change input');
select is(public.load_invoice_capture_v1('65700000-0000-4000-8000-000000000001')#>>'{draft,sourcePath}',
 (select input->>'sourcePath' from capture_inputs where name='first'),'resume retains exact original source');
select is(public.load_invoice_capture_v1('65700000-0000-4000-8000-000000000001')->'mappings','[]'::jsonb,'unknown variant never yields a guessed mapping');
select is(jsonb_array_length(public.load_invoice_capture_v1()->'reviews'),1,'saved review is discoverable');
insert into capture_inputs select 'unknown',i,public.write_invoice_capture_v1(i) from (
 select jsonb_set(jsonb_set(pg_temp.capture_create('65700000-0000-4000-8000-000000000002'),'{document,invoice_date}','null'),'{document,currency}','null') i) q;
select is((select receipt#>'{document,invoice_date}' from capture_inputs where name='unknown'),'null'::jsonb,'unknown date stays null');
select is((select count(*) from public.invoices),0::bigint,'unknown date does not become today');
insert into capture_inputs select 'save',i,public.write_invoice_capture_v1(i) from (
 select jsonb_build_object('id','65700000-0000-4000-8000-000000000002','requestId',gen_random_uuid(),'revision',1,'action','save',
  'document',(select receipt->'document' from capture_inputs where name='unknown'),'choices','[]'::jsonb,'checkedSource',false) i) q;
select is((select receipt->>'revision' from capture_inputs where name='save'),'2','save advances version');
select is(public.write_invoice_capture_v1((select input from capture_inputs where name='save')),(select receipt from capture_inputs where name='save'),'lost save response is retryable');
select throws_ok($$select public.write_invoice_capture_v1(jsonb_set(input,'{requestId}',to_jsonb(gen_random_uuid()))) from capture_inputs where name='save'$$,
 '23505','conflict: Review changed; reload before saving','stale editor cannot overwrite saved progress');
select throws_ok($$select public.write_invoice_capture_v1(jsonb_set(pg_temp.capture_create(gen_random_uuid()),'{sourcePath}',to_jsonb('org/'||(select org_id from capture_orgs where name='b')::text||'/other.pdf')))$$,
 '42501','forbidden: Source unavailable','foreign source path rejected by database');
select throws_ok($$select public.write_invoice_capture_v1(jsonb_set(pg_temp.capture_create(gen_random_uuid()),'{sourcePath}',to_jsonb('org/'||public.current_organization_id()::text||'/../other.pdf')))$$,
 '42501','forbidden: Source unavailable','source traversal rejected');
select throws_ok($$select public.write_invoice_capture_v1(jsonb_set(pg_temp.capture_confirm('65700000-0000-4000-8000-000000000001'),'{confirmation,identity,grossMinor}','"1"'))$$,
 '22023','invalid: Financial lines must reconcile to the original document amount','late financial failure rolls back entire capture transaction');
select is((select count(*) from public.invoices),0::bigint,'late error leaves no false dated invoice');
select is(public.load_invoice_capture_v1('65700000-0000-4000-8000-000000000001')#>>'{draft,revision}','1','failed confirmation does not advance draft');
select throws_ok($$select public.write_invoice_capture_v1(jsonb_set(pg_temp.capture_confirm('65700000-0000-4000-8000-000000000001'),'{sourceHash}',to_jsonb(repeat('b',64))))$$,
 '22023','invalid: Review the original document before confirming','changed source hash cannot confirm');
insert into capture_inputs select 'confirmed',i,public.write_invoice_capture_v1(i) from (select pg_temp.capture_confirm('65700000-0000-4000-8000-000000000001') i) q;
select is((select receipt->>'state' from capture_inputs where name='confirmed'),'confirmed','explicit review posts via P05');
select is(public.write_invoice_capture_v1((select input from capture_inputs where name='confirmed')),(select receipt from capture_inputs where name='confirmed'),'confirmed retry returns original financial receipt');
select is((select sum(amount_minor)::text from public.spend_events),'10000','purchase contributes once');
select is((select total_amount from public.invoices),null::numeric,'legacy two-decimal total is not a second monetary authority');
select is((select count(*) from public.inventory_changes),0::bigint,'confirm never receives inventory');
select is((select count(*) from public.invoices),0::bigint,'financial-only reference stays outside the installed mobile receiving list');
select ok(public.invoice_capture_source_allowed_v1((select input->>'sourcePath' from capture_inputs where name='first')),'authorized operator can view saved purchase source');
select is((select count(*) from public.invoices where paid_at is not null or review_status='approved'),0::bigint,'confirm neither pays nor approves receiving');
select is(public.load_invoice_capture_v1('65700000-0000-4000-8000-000000000001')#>>'{draft,state}','confirmed','resume shows real financial receipt');
insert into capture_inputs select 'duplicate',i,public.write_invoice_capture_v1(i) from (select pg_temp.capture_create('65700000-0000-4000-8000-000000000003') i) q;
insert into capture_inputs select 'candidate',i,public.write_invoice_capture_v1(i) from (select pg_temp.capture_confirm('65700000-0000-4000-8000-000000000003') i) q;
select is((select receipt->>'state' from capture_inputs where name='candidate'),'needs_review','duplicate is an explicit decision');
select is((select count(*) from public.spend_events),1::bigint,'duplicate proposal does not increase spend');
insert into capture_inputs select 'linked',i,public.write_invoice_capture_v1(i) from (
 select jsonb_set(pg_temp.capture_confirm('65700000-0000-4000-8000-000000000003',2),'{linkClaimId}',(select receipt#>'{result,purchase,claimId}' from capture_inputs where name='confirmed')) i) q;
select is((select receipt->>'state' from capture_inputs where name='linked'),'linked','operator links whole purchase evidence');
select is((select count(*) from public.spend_events),1::bigint,'linked second document remains one spend fact');
reset role;
insert into storage.objects(bucket_id,name) select 'invoices',input->>'sourcePath' from capture_inputs where name='first';
select ok(public.invoice_capture_source_protected_v1((select org_id from capture_orgs where name='a'),(select input->>'sourcePath' from capture_inputs where name='first')),'service lookup identifies registered source');
select ok(not public.invoice_capture_source_protected_v1((select org_id from capture_orgs where name='b'),(select input->>'sourcePath' from capture_inputs where name='first')),'source registration lookup is explicitly tenant-scoped');
select test_set_auth_uid((select user_id from capture_orgs where name='a'));
select is((select count(*) from storage.objects where bucket_id='invoices'),1::bigint,'operator can read saved source through real Storage RLS');
select is(public.write_invoice_capture_v1(jsonb_build_object('id','65700000-0000-4000-8000-000000000002','requestId',gen_random_uuid(),'revision',2,'action','reject'))->>'state','rejected','reject is explicit and persistent');
select throws_ok($$select public.write_invoice_capture_v1(pg_temp.capture_confirm('65700000-0000-4000-8000-000000000002',3))$$,
 '23505','conflict: Review changed; reload before saving','rejected draft cannot be posted');
select test_set_auth_uid((select user_id from capture_orgs where name='b'));
select is((select count(*) from public.invoice_capture_reviews),0::bigint,'RLS isolates private review drafts');
select throws_ok($$select public.load_invoice_capture_v1('65700000-0000-4000-8000-000000000001')$$,'42501','forbidden: Review unavailable','other tenant cannot read source context');
select throws_ok($$select public.write_invoice_capture_v1(input) from capture_inputs where name='first'$$,'42501','forbidden: Review unavailable','other tenant cannot replay a receipt');
select test_set_auth_uid((select user_id from capture_orgs where name='staff'));
select is((select count(*) from storage.objects where bucket_id='invoices'),0::bigint,'Storage RLS hides captured source from staff');
with deleted as (delete from storage.objects where bucket_id='invoices' returning id) select is(count(*),0::bigint,'staff cannot delete saved purchase evidence') from deleted;
select ok(not public.invoice_capture_source_allowed_v1((select input->>'sourcePath' from capture_inputs where name='first')),'staff cannot read captured source through Storage');
select ok(public.invoice_capture_source_allowed_v1('org/'||public.current_organization_id()::text||'/legacy-invoice.pdf'),'unrelated legacy receiving source permissions stay unchanged');
select is((select count(*) from public.invoices),0::bigint,'staff cannot read financial-only metadata through legacy invoices');
select throws_ok($$select public.load_invoice_capture_v1()$$,'42501','forbidden: Purchase review permission required','staff cannot read purchase inbox');
select throws_ok($$select public.write_invoice_capture_v1(pg_temp.capture_create(gen_random_uuid()))$$,'42501','forbidden: Purchase review permission required','staff cannot create review');
reset role;
update public.role_capabilities set granted=false where role='owner' and capability='invoice.confirm';
select test_set_auth_uid((select user_id from capture_orgs where name='a'));
select ok(not public.invoice_capture_source_allowed_v1((select input->>'sourcePath' from capture_inputs where name='first')),'revoked owner cannot read saved source through Storage');
select throws_ok($$select public.load_invoice_capture_v1()$$,'42501','forbidden: Purchase review permission required','revoked owner capability is enforced');
select * from finish();
rollback;
