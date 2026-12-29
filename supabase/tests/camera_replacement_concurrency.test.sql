\i supabase/tests/setup.sql
create extension if not exists dblink with schema extensions;
select plan(7);
select set_config('request.jwt.claim.role','service_role',false);

-- Committed fixture so independent sessions exercise real lock contention.
insert into organizations(id,name,vertical,plan,paid_camera_count,billing_status) values('b8100000-0000-4000-8000-000000000001','Replacement concurrency','other','pro',5,'active');
insert into auth.users(id,email) values('b8700000-0000-4000-8000-000000000001','replacement-race@example.test');
insert into users(id,organization_id,email,name,role) values('b8700000-0000-4000-8000-000000000001',
  'b8100000-0000-4000-8000-000000000001','replacement-race@example.test','Owner','owner');
insert into locations(id,organization_id,name) values('b8200000-0000-4000-8000-000000000001','b8100000-0000-4000-8000-000000000001','Building');
insert into agents(id,organization_id,token_hash,status) values('b8300000-0000-4000-8000-000000000001','b8100000-0000-4000-8000-000000000001','replacement-race','online');
insert into cameras(id,organization_id,label,connection_type,status,agent_ref,frame_egress_acknowledged_at,frame_egress_acknowledged_by)
  select id,'b8100000-0000-4000-8000-000000000001',label,'rtsp',status::camera_status_t,
    'b8300000-0000-4000-8000-000000000001',now(),'b8700000-0000-4000-8000-000000000001'
  from (values ('b8400000-0000-4000-8000-000000000001'::uuid,'Old','active'),
    ('b8400000-0000-4000-8000-000000000002'::uuid,'First','discovered'),
    ('b8400000-0000-4000-8000-000000000003'::uuid,'Second','discovered')) as c(id,label,status);
insert into rooms (id, organization_id, location_id, name) values
    ('b8500000-0000-4000-8000-000000000001', 'b8100000-0000-4000-8000-000000000001', 'b8200000-0000-4000-8000-000000000001', 'Pantry');
  update public.cameras set room_id='b8500000-0000-4000-8000-000000000001' where id='b8400000-0000-4000-8000-000000000001';

select extensions.dblink_connect('replacement_first',format('dbname=%L port=%s',current_database(),current_setting('port')));
select extensions.dblink_connect('replacement_second',format('dbname=%L port=%s',current_database(),current_setting('port')));
select extensions.dblink_connect('replacement_retry',format('dbname=%L port=%s',current_database(),current_setting('port')));
select extensions.dblink_exec(name, $$set request.jwt.claim.sub='b8700000-0000-4000-8000-000000000001';
  set request.jwt.claim.role='authenticated'; set role authenticated; set statement_timeout='15s'$$)
  from unnest(array['replacement_first','replacement_second','replacement_retry']) as name;
select extensions.dblink_exec('replacement_first','begin');
select * from extensions.dblink('replacement_first', $$select replace_camera_for_room('b8400000-0000-4000-8000-000000000002',
  'b8500000-0000-4000-8000-000000000001','First',true,'b8400000-0000-4000-8000-000000000001')$$) as result(value text);
select extensions.dblink_send_query('replacement_second', $$select replace_camera_for_room('b8400000-0000-4000-8000-000000000003',
  'b8500000-0000-4000-8000-000000000001','Second',true,'b8400000-0000-4000-8000-000000000001')$$);
select extensions.dblink_send_query('replacement_retry', $$select replace_camera_for_room('b8400000-0000-4000-8000-000000000002',
  'b8500000-0000-4000-8000-000000000001','First',true,'b8400000-0000-4000-8000-000000000001')$$);
select pg_sleep(0.1);
select is(extensions.dblink_is_busy('replacement_second'),1,'competing replacement waits for the first transaction');
select is(extensions.dblink_is_busy('replacement_retry'),1,'lost-response retry waits for the first transaction');
select extensions.dblink_exec('replacement_first','commit');
select * from extensions.dblink_get_result('replacement_second',false) as result(value text);
select matches(extensions.dblink_error_message('replacement_second'),'camera assignment changed',
  'loser sees a stale-assignment conflict after the winner commits');
select * from extensions.dblink_get_result('replacement_retry') as result(value text);
select is((select id from cameras where room_id='b8500000-0000-4000-8000-000000000001'),
  'b8400000-0000-4000-8000-000000000002'::uuid,'winner retains the room');
select is((select status::text from cameras where id='b8400000-0000-4000-8000-000000000001'),'paused','old camera pauses once');
select is((select status::text from cameras where id='b8400000-0000-4000-8000-000000000002'),'active','winner remains active after retry');
select is((select status::text from cameras where id='b8400000-0000-4000-8000-000000000003'),'discovered','loser never activates');
select extensions.dblink_disconnect(name) from unnest(array['replacement_first','replacement_second','replacement_retry']) as name;
delete from organizations where id='b8100000-0000-4000-8000-000000000001';
delete from auth.users where id='b8700000-0000-4000-8000-000000000001';
select * from finish();
