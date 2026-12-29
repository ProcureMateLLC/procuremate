\i supabase/tests/setup.sql
create extension if not exists dblink with schema extensions;
select plan(8);
\ir fixtures/phone_camera_setup.sql

select extensions.dblink_connect(name,format('dbname=%L port=%s',current_database(),current_setting('port')))
 from unnest(array['phone_first','phone_second','phone_retry']) name;
select extensions.dblink_exec(name,$$set request.jwt.claim.sub='a5460002-0000-4000-8000-000000000001';
 set request.jwt.claim.role='authenticated'; set role authenticated; set statement_timeout='15s'$$)
 from unnest(array['phone_first','phone_second','phone_retry']) name;
select extensions.dblink_exec('phone_first','begin');
select * from extensions.dblink('phone_first',$$select test_phone_start()$$) as result(value jsonb);
select extensions.dblink_send_query('phone_second',$$select test_phone_start('a5460007-0000-4000-8000-000000000002')$$);
select extensions.dblink_send_query('phone_retry',$$select test_phone_start()$$);
select pg_sleep(0.1);
select is(extensions.dblink_is_busy('phone_second'),1,'second phone waits for the first start transaction');
select is(extensions.dblink_is_busy('phone_retry'),1,'lost-response retry waits for original start');
select extensions.dblink_exec('phone_first','commit');
select * from extensions.dblink_get_result('phone_second',false) as result(value jsonb);
select matches(extensions.dblink_error_message('phone_second'),'another phone is setting up','loser cannot replace live phone');
select * from extensions.dblink_get_result('phone_retry') as result(value jsonb);
select is((select count(*)::int from camera_setup.sessions where agent_id='a5460003-0000-4000-8000-000000000001'),1,'one session after concurrent retry');

-- Complete authorization/preparation through real functions before racing save.
select test_phone_update('endpoint','{"address":"192.168.5.10","port":50000,"certificate_sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}');
select test_phone_update('authorize','{"nonce_hash":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","authorization_id":"a5460008-0000-4000-8000-000000000001"}');
select test_phone_update('prepare','{"camera_id":"a5460006-0000-4000-8000-000000000001","room_id":"a5460005-0000-4000-8000-000000000001","monitoring_box":{"x":0.1,"y":0.1,"width":0.5,"height":0.5},"frame_age_ms":10}');
-- Drain asynchronous result streams before reusing those connections.
select * from extensions.dblink_get_result('phone_second',false) as result(value jsonb);
select * from extensions.dblink_get_result('phone_retry') as result(value jsonb);
select extensions.dblink_exec('phone_first','begin');
select * from extensions.dblink('phone_first',$$select phone_camera_setup_commit((test_phone_start()->>'id')::uuid,true)$$) as result(value jsonb);
select extensions.dblink_send_query('phone_retry',$$select phone_camera_setup_commit((test_phone_start()->>'id')::uuid,true)$$);
select pg_sleep(0.1);
select is(extensions.dblink_is_busy('phone_retry'),1,'duplicate save waits for the authoritative transaction');
select extensions.dblink_exec('phone_first','commit');
select * from extensions.dblink_get_result('phone_retry') as result(value jsonb);
select is((select count(*)::int from zones where camera_id='a5460006-0000-4000-8000-000000000001'),1,'concurrent save creates one watched area');
select is((select count(*)::int from audit_log where organization_id='a5460001-0000-4000-8000-000000000001' and metadata->>'operation'='phone_camera_setup'),1,'concurrent save produces one audit receipt');
select is((select count(*)::int from inventory_changes where organization_id='a5460001-0000-4000-8000-000000000001'),0,'concurrent setup never changes stock');
select extensions.dblink_disconnect(name) from unnest(array['phone_first','phone_second','phone_retry']) name;
delete from organizations where id='a5460001-0000-4000-8000-000000000001';
delete from auth.users where id in ('a5460002-0000-4000-8000-000000000001','a5460002-0000-4000-8000-000000000002');
drop function public.test_phone_start(uuid);
drop function public.test_phone_update(text,jsonb);
select * from finish();
