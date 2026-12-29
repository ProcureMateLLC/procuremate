\i supabase/tests/setup.sql
create extension if not exists dblink with schema extensions;
select no_plan();
\ir fixtures/camera_reassociation.sql
select extensions.dblink_connect(name,format('dbname=%L port=%s',current_database(),current_setting('port')))
 from unnest(array['lifecycle_first','lifecycle_reconnect']) name;
select extensions.dblink_exec(name,$$set request.jwt.claim.sub='b5620000-0000-4000-8000-000000000001';
 set request.jwt.claim.role='authenticated'; set role authenticated; set statement_timeout='15s'$$)
 from unnest(array['lifecycle_first','lifecycle_reconnect']) name;

select extensions.dblink_exec('lifecycle_first','begin');
select * from extensions.dblink('lifecycle_first',
 $$select revoke_agent('b5630000-0000-4000-8000-000000000001')$$) as result(value text);
select extensions.dblink_send_query('lifecycle_reconnect','select test_reconnect()');
select pg_sleep(0.1);
select is(extensions.dblink_is_busy('lifecycle_reconnect'),1,'reconnect waits for concurrent helper revocation');
select extensions.dblink_exec('lifecycle_first','commit');
select * from extensions.dblink_get_result('lifecycle_reconnect',false) as result(value text);
select matches(extensions.dblink_error_message('lifecycle_reconnect'),'both cameras must belong',
 'revocation wins and prevents a reconnect commit');
select * from extensions.dblink_get_result('lifecycle_reconnect',false) as result(value text);
select is((select count(*)::int from camera_reassociations),0,'revocation race creates no receipt');
select is((select ip_address from cameras where id='b5660000-0000-4000-8000-000000000001'),
 '192.168.5.1','revocation race leaves the saved endpoint unchanged');

update agents set token_hash='reconnect-test',status='online' where id='b5630000-0000-4000-8000-000000000001';
select extensions.dblink_exec('lifecycle_first','begin');
select * from extensions.dblink('lifecycle_first',
 $$select delete_room('b5650000-0000-4000-8000-000000000001')$$) as result(value text);
select extensions.dblink_send_query('lifecycle_reconnect','select test_reconnect()');
select pg_sleep(0.1);
select is(extensions.dblink_is_busy('lifecycle_reconnect'),1,'reconnect waits for concurrent room removal');
select extensions.dblink_exec('lifecycle_first','commit');
select * from extensions.dblink_get_result('lifecycle_reconnect',false) as result(value text);
select matches(extensions.dblink_error_message('lifecycle_reconnect'),'camera details changed',
 'stale reconnect cannot restore a deleted room');
select is((select count(*)::int from camera_reassociations),0,'room removal race creates no receipt');
select is((select room_id from cameras where id='b5660000-0000-4000-8000-000000000001'),null::uuid,
 'deleted room stays detached');
select is((select status::text from cameras where id='b5660000-0000-4000-8000-000000000001'),'paused',
 'room removal race cannot resume monitoring');

select extensions.dblink_disconnect(name) from unnest(array['lifecycle_first','lifecycle_reconnect']) name;
delete from organizations where id='b5610000-0000-4000-8000-000000000001';
delete from auth.users where id in('b5620000-0000-4000-8000-000000000001','b5620000-0000-4000-8000-000000000002');
drop function public.test_reconnect(uuid,uuid,uuid);
drop table public.test_reconnect_snapshots;
select * from finish();
