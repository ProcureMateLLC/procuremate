\i supabase/tests/setup.sql
begin;
select no_plan();
do $$
declare o uuid; u uuid; ob uuid; ub uuid; l uuid; r uuid;
begin
  select org_id,user_id into o,u from test_make_camera_org('placement_summary');
  select org_id,user_id into ob,ub from test_make_camera_org('placement_summary_other');
  perform set_config('test.place.org',o::text,true);
  perform set_config('test.place.owner',u::text,true);
  perform set_config('request.jwt.claim.role','service_role',true);
  insert into agents(id,organization_id,token_hash,status) values
    ('bc100000-0000-4000-8000-000000000001',o,'synthetic-placement-1','online'),
    ('bc100000-0000-4000-8000-000000000002',o,'synthetic-placement-2','online');
  insert into locations(organization_id,name) values(o,'Main') returning id into l;
  insert into rooms(organization_id,location_id,name) values(o,l,'Pantry') returning id into r;
  insert into cameras(id,organization_id,label,status,connection_type,room_id) values
    ('bc300000-0000-4000-8000-000000000001',o,'Pantry','paused','rtsp',r),
    ('bc300000-0000-4000-8000-000000000002',ob,'Other','paused','rtsp',null),
    ('bc300000-0000-4000-8000-000000000003',o,'Empty','paused','rtsp',null);
  insert into zones(organization_id,camera_id,label,bounding_box,updated_at,created_at) values
    (o,'bc300000-0000-4000-8000-000000000001','Inventory area','{"x":0,"y":0,"width":0.5,"height":0.5}',
      date_trunc('hour',now())-interval '2 hours 30 minutes',now()-interval '1 day'),
    (o,'bc300000-0000-4000-8000-000000000001','Inventory area','{"x":0,"y":0,"width":0.5,"height":0.5}',
      now(),now());
  insert into camera_health_hourly(organization_id,camera_id,agent_id,hour,counters)
   select o,'bc300000-0000-4000-8000-000000000001',a,h,c
   from (values
    ('bc100000-0000-4000-8000-000000000001'::uuid,date_trunc('hour',now())-interval '3 hours','{"monitored_seconds":999,"scene_checks_moved":99}'::jsonb),
    ('bc100000-0000-4000-8000-000000000001'::uuid,date_trunc('hour',now())-interval '2 hours','{"monitored_seconds":30,"windows_inside_palm":4,"windows_short_candidate":2,"windows_shallow_candidate":3,"reaches_sent":5,"scene_checks_moved":3}'::jsonb),
    ('bc100000-0000-4000-8000-000000000002'::uuid,date_trunc('hour',now())-interval '2 hours','{"monitored_seconds":20,"windows_inside_palm":2,"reaches_sent":1,"scene_checks_moved":2}'::jsonb),
    ('bc100000-0000-4000-8000-000000000001'::uuid,date_trunc('hour',now())-interval '1 hour','{"monitored_seconds":10,"scene_checks_steady":2}'::jsonb)
   ) x(a,h,c);
end $$;
select function_privs_are('public','camera_placement_summary',array['uuid[]','timestamp with time zone','timestamp with time zone'],'anon',array[]::name[],'anon cannot read placement');
select function_privs_are('public','camera_placement_summary',array['uuid[]','timestamp with time zone','timestamp with time zone'],'authenticated',array['EXECUTE']::name[],'member may read own aggregates');
select test_set_auth_uid(current_setting('test.place.owner')::uuid);
select results_eq($$select * from camera_placement_summary(
 array['bc300000-0000-4000-8000-000000000001'::uuid,'bc300000-0000-4000-8000-000000000002','bc300000-0000-4000-8000-000000000003'],
 now()-interval '7 days',date_trunc('hour',now())-interval '1 hour') order by camera_id$$,
 $$values ('bc300000-0000-4000-8000-000000000001'::uuid,60::bigint,6::bigint,5::bigint,6::bigint,0::bigint,2::bigint),
 ('bc300000-0000-4000-8000-000000000003'::uuid,0::bigint,0::bigint,0::bigint,0::bigint,0::bigint,0::bigint)$$,
 'own cameras only, summed across agents, separate scene bound, oldest zone chosen, zero for no rows');
select is((select count(*) from camera_placement_summary(null,now(),now())),0::bigint,'null ids return no rows');
select is((select count(*) from camera_placement_summary('{}',now(),now())),0::bigint,'empty ids return no rows');
select throws_ok($$select * from camera_placement_summary(array(select gen_random_uuid() from generate_series(1,201)),now(),now())$$,
 '22023','invalid: too many cameras','201 ids rejected');
reset role;
-- A redraw excludes the entire bucket that began earlier, including moved-scene counts.
update zones set updated_at=now() where camera_id='bc300000-0000-4000-8000-000000000001';
select test_set_auth_uid(current_setting('test.place.owner')::uuid);
select is((select monitored_seconds from camera_placement_summary(array['bc300000-0000-4000-8000-000000000001'::uuid],now()-interval '7 days',now()-interval '7 days')),0::bigint,'redraw excludes older hour buckets');
select is((select scene_checks_moved from camera_placement_summary(array['bc300000-0000-4000-8000-000000000001'::uuid],now()-interval '7 days',now()-interval '7 days')),0::bigint,'redraw clears prior moved result');
reset role;
insert into camera_health_hourly(organization_id,camera_id,agent_id,hour,counters) values
 (current_setting('test.place.org')::uuid,'bc300000-0000-4000-8000-000000000003','bc100000-0000-4000-8000-000000000001',date_trunc('hour',now())-interval '9 days','{"monitored_seconds":999}'),
 (current_setting('test.place.org')::uuid,'bc300000-0000-4000-8000-000000000003','bc100000-0000-4000-8000-000000000001',date_trunc('hour',now())-interval '7 days','{"monitored_seconds":12}');
select test_set_auth_uid(current_setting('test.place.owner')::uuid);
select is((select monitored_seconds from camera_placement_summary(array['bc300000-0000-4000-8000-000000000003'::uuid],now()-interval '30 days',now()-interval '30 days')),12::bigint,'lower bounds clamp to eight days');
select test_set_auth_uid(gen_random_uuid());
select is((select count(*) from camera_placement_summary(array['bc300000-0000-4000-8000-000000000001'::uuid],now()-interval '7 days',now())),0::bigint,'no-org caller sees no data');
reset role;
select * from finish();
rollback;
