\i supabase/tests/setup.sql
create extension if not exists dblink with schema extensions;
select plan(4);

delete from organizations where id='d7100000-0000-4000-8000-000000000001';
insert into organizations(id,name,vertical,plan,billing_status)
  values('d7100000-0000-4000-8000-000000000001','Billing camera race','other','pro','active');

create function public.test_billing_camera_claim(p_id uuid) returns text language plpgsql as $$
begin
  -- Model a trusted camera-ingestion write in each independent connection.
  -- The plan-capacity trigger also guards service-role writes.
  perform set_config('request.jwt.claim.role','service_role',true);
  insert into cameras(id,organization_id,label,status,connection_type)
    values(p_id,'d7100000-0000-4000-8000-000000000001','Race camera','active','rtsp');
  return 'claimed';
exception when others then return sqlerrm;
end $$;
select extensions.dblink_connect('billing_first',format('dbname=%L port=%s',current_database(),current_setting('port')));
select extensions.dblink_connect('billing_second',format('dbname=%L port=%s',current_database(),current_setting('port')));
select extensions.dblink_exec('billing_first','begin; set statement_timeout = ''15s''');
select extensions.dblink_exec('billing_second','set statement_timeout = ''15s''');
select is((select result from extensions.dblink('billing_first',
  $$select test_billing_camera_claim('d7200000-0000-4000-8000-000000000001')$$) as t(result text)),
  'claimed','first activation takes the included Pro slot');
select extensions.dblink_send_query('billing_second',
  $$select test_billing_camera_claim('d7200000-0000-4000-8000-000000000002')$$);
select pg_sleep(0.1);
select is(extensions.dblink_is_busy('billing_second'),1,'simultaneous activation waits on the organization lock');
select extensions.dblink_exec('billing_first','commit');
select is((select result from extensions.dblink_get_result('billing_second') as t(result text)),
  'conflict: camera allowance reached. Disconnect an existing camera or review Settings > Billing',
  'second activation sees the committed slot and is rejected');
select is((select count(*)::integer from cameras where organization_id='d7100000-0000-4000-8000-000000000001'),1,
  'the race never creates a second billable camera');
select extensions.dblink_disconnect('billing_first');
select extensions.dblink_disconnect('billing_second');
drop function public.test_billing_camera_claim(uuid);
delete from organizations where id='d7100000-0000-4000-8000-000000000001';
select * from finish();
