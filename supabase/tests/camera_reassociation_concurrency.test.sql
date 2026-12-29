\i supabase/tests/setup.sql
create extension if not exists dblink with schema extensions;
select no_plan();
\ir fixtures/camera_reassociation.sql
select extensions.dblink_connect(name,format('dbname=%L port=%s',current_database(),current_setting('port')))
 from unnest(array['reconnect_first','reconnect_retry','reconnect_other','reconnect_discovery','reconnect_activate']) name;
select extensions.dblink_exec(name,$$set request.jwt.claim.sub='b5620000-0000-4000-8000-000000000001';
 set request.jwt.claim.role='authenticated'; set role authenticated; set statement_timeout='15s'$$)
 from unnest(array['reconnect_first','reconnect_retry','reconnect_other','reconnect_discovery','reconnect_activate']) name;
select extensions.dblink_exec('reconnect_first','begin');
select * from extensions.dblink('reconnect_first','select test_reconnect()') as result(value text);
select extensions.dblink_send_query('reconnect_retry','select test_reconnect()');
select extensions.dblink_send_query('reconnect_other',
 $$select test_reconnect('b5670000-0000-4000-8000-000000000002','b5660000-0000-4000-8000-000000000003')$$);
select extensions.dblink_send_query('reconnect_discovery',
 $$update cameras set ip_address='192.168.5.23' where id='b5660000-0000-4000-8000-000000000002' returning id$$);
select extensions.dblink_send_query('reconnect_activate',
 $$select activate_camera_for_room('b5660000-0000-4000-8000-000000000002','b5650000-0000-4000-8000-000000000001','Camera',true)$$);
select pg_sleep(0.1);
select is(extensions.dblink_is_busy(name),1,name || ' waits for camera locks')
 from unnest(array['reconnect_retry','reconnect_other','reconnect_discovery','reconnect_activate']) name;
select extensions.dblink_exec('reconnect_first','commit');
select * from extensions.dblink_get_result('reconnect_retry') as result(value text);
select * from extensions.dblink_get_result('reconnect_other',false) as result(value text);
select matches(extensions.dblink_error_message('reconnect_other'),'camera details changed','competing reconnect loses without changing another camera');
select * from extensions.dblink_get_result('reconnect_discovery',false) as result(value text);
select matches(extensions.dblink_error_message('reconnect_discovery'),'discovery was reconnected','stale discovery cannot resurrect alias');
select * from extensions.dblink_get_result('reconnect_activate',false) as result(value text);
select matches(extensions.dblink_error_message('reconnect_activate'),'discovery was reconnected','concurrent activation cannot consume alias');
select is((select count(*)::int from camera_reassociations where organization_id='b5610000-0000-4000-8000-000000000001'),1,'concurrent retry creates one receipt');
select is((select ip_address from cameras where id='b5660000-0000-4000-8000-000000000001'),'192.168.5.2','saved endpoint is the winning target');
select is((select status::text from cameras where id='b5660000-0000-4000-8000-000000000001'),'paused','races do not resume monitoring');
select extensions.dblink_disconnect(name)
 from unnest(array['reconnect_first','reconnect_retry','reconnect_other','reconnect_discovery','reconnect_activate']) name;
delete from organizations where id='b5610000-0000-4000-8000-000000000001';
delete from auth.users where id in('b5620000-0000-4000-8000-000000000001','b5620000-0000-4000-8000-000000000002');
drop function public.test_reconnect(uuid,uuid,uuid);
drop table public.test_reconnect_snapshots;
select * from finish();
