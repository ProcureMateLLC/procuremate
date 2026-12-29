\ir setup.sql
create extension if not exists dblink with schema extensions;
select no_plan();
create temp table capture_race_org as select * from test_make_org('capture-race-'||gen_random_uuid()::text);
create temp table capture_race_inputs(name text,input jsonb);
insert into capture_race_inputs select 'create',jsonb_build_object('id','65700000-0000-4000-8000-000000000099','requestId','65700000-0000-4000-8000-000000000099',
 'revision',0,'action','create','sourcePath','org/'||org_id::text||'/race.pdf','sourceHash',repeat('a',64),
 'document','{"version":"invoice-document-v2","authority":"draft","lines":[]}'::jsonb) from capture_race_org;
insert into capture_race_inputs select 'save',jsonb_build_object('id','65700000-0000-4000-8000-000000000099','requestId','65700000-0000-4000-8000-000000000098',
 'revision',1,'action','save','document','{"version":"invoice-document-v2","authority":"draft","lines":[]}'::jsonb,'choices','[]'::jsonb,'checkedSource',false);
select extensions.dblink_connect('capture_first',format('dbname=%L port=%s',current_database(),current_setting('port')));
select extensions.dblink_connect('capture_retry',format('dbname=%L port=%s',current_database(),current_setting('port')));
select extensions.dblink_exec('capture_first',format('set role authenticated; set request.jwt.claim.sub=%L; set request.jwt.claim.role=''authenticated''',user_id)) from capture_race_org;
select extensions.dblink_exec('capture_retry',format('set role authenticated; set request.jwt.claim.sub=%L; set request.jwt.claim.role=''authenticated''',user_id)) from capture_race_org;
select extensions.dblink_exec('capture_first','begin');
create temp table capture_race_receipt as select result from capture_race_inputs cross join lateral extensions.dblink('capture_first',format('select public.write_invoice_capture_v1(%L::jsonb)',input)) as r(result jsonb) where name='create';
select is(extensions.dblink_send_query('capture_retry',format('select public.write_invoice_capture_v1(%L::jsonb)',input)),1,'concurrent duplicate create sent') from capture_race_inputs where name='create';
select pg_sleep(0.1);
select is(extensions.dblink_is_busy('capture_retry'),1,'second create waits for first transaction');
select extensions.dblink_exec('capture_first','commit');
select is((select result from extensions.dblink_get_result('capture_retry') as r(result jsonb)),(select result from capture_race_receipt),'concurrent duplicate returns exact original draft receipt');
select * from extensions.dblink_get_result('capture_retry') as drained(result jsonb);
select extensions.dblink_exec('capture_first','begin');
select result from capture_race_inputs cross join lateral extensions.dblink('capture_first',format('select public.write_invoice_capture_v1(%L::jsonb)',input)) as r(result jsonb) where name='save';
select extensions.dblink_disconnect('capture_first');
select is((select revision from public.invoice_capture_reviews where id='65700000-0000-4000-8000-000000000099'),1,'disconnect before commit leaves saved draft revision unchanged');
select is((select count(*) from public.invoice_capture_write_receipts where review_id='65700000-0000-4000-8000-000000000099'),1::bigint,'disconnect leaves no false saved receipt');
select is((select result->>'revision' from capture_race_inputs cross join lateral extensions.dblink('capture_retry',format('select public.write_invoice_capture_v1(%L::jsonb)',input)) as r(result jsonb) where name='save'),'2','same request succeeds after reconnect');
select is((select count(*) from public.spend_events where organization_id=(select org_id from capture_race_org)),0::bigint,'draft races never post financial facts');
select extensions.dblink_disconnect('capture_retry');
delete from public.organizations where id=(select org_id from capture_race_org);
delete from auth.users where id=(select user_id from capture_race_org);
select * from finish();
