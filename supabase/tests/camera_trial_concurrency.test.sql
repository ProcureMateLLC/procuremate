\i supabase/tests/setup.sql
create extension if not exists dblink with schema extensions;
select plan(4);

delete from organizations where id='d9100000-0000-4000-8000-000000000001';
insert into organizations(id,name,vertical,plan,billing_status)
  values('d9100000-0000-4000-8000-000000000001','Trial camera race','other','starter','trialing');

insert into agents(id,organization_id,token_hash,status,agent_version) values('d9300000-0000-4000-8000-000000000001','d9100000-0000-4000-8000-000000000001','trial-race-agent','online','0.3.19');

create function public.test_trial_camera_claim(p_id uuid) returns text language plpgsql as $$
begin
  -- Model a trusted camera-ingestion write in each independent connection.
  -- The plan-capacity trigger also guards service-role writes.
  perform set_config('request.jwt.claim.role','service_role',true);
  insert into cameras(id,organization_id,label,status,connection_type,agent_ref)
    values(p_id,'d9100000-0000-4000-8000-000000000001','Race camera','active','rtsp','d9300000-0000-4000-8000-000000000001');
  return 'claimed';
exception when others then return sqlerrm;
end $$;
select extensions.dblink_connect('trial_first',format('dbname=%L port=%s',current_database(),current_setting('port')));
select extensions.dblink_connect('trial_second',format('dbname=%L port=%s',current_database(),current_setting('port')));
select extensions.dblink_exec('trial_first','begin; set statement_timeout = ''15s''');
select extensions.dblink_exec('trial_second','set statement_timeout = ''15s''');
select is((select result from extensions.dblink('trial_first',
  $$select test_trial_camera_claim('d9200000-0000-4000-8000-000000000001')$$) as t(result text)),
  'claimed','first activation takes the single trial slot');
select extensions.dblink_send_query('trial_second',
  $$select test_trial_camera_claim('d9200000-0000-4000-8000-000000000002')$$);
select pg_sleep(0.1);
select is(extensions.dblink_is_busy('trial_second'),1,'simultaneous activation waits on the organization lock');
select extensions.dblink_exec('trial_first','commit');
select is((select result from extensions.dblink_get_result('trial_second') as t(result text)),
  'conflict: camera allowance reached. Disconnect an existing camera or review Settings > Billing',
  'second activation sees the committed slot and is rejected');
select is((select count(*)::integer from cameras where organization_id='d9100000-0000-4000-8000-000000000001'),1,
  'the race never creates a second trial camera');
select extensions.dblink_disconnect('trial_first');
select extensions.dblink_disconnect('trial_second');
drop function public.test_trial_camera_claim(uuid);
delete from organizations where id='d9100000-0000-4000-8000-000000000001';
select * from finish();
