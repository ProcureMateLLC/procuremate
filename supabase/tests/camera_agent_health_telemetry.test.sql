\i supabase/tests/setup.sql
begin;
select no_plan();

select has_table('public','agent_health_hourly','agent history exists');
select has_table('public','camera_health_hourly','camera history exists');
select has_table('public','agent_lifecycle_events','lifecycle history exists');
select has_function('public','record_agent_health',array['uuid','uuid','jsonb','jsonb','jsonb'],'one recorder owns telemetry');

do $$
declare o uuid; u uuid; ob uuid; ub uuid; l uuid; lb uuid;
begin
  select org_id,user_id into o,u from test_make_camera_org('hourly_health');
  select org_id,user_id into ob,ub from test_make_camera_org('hourly_health_other');
  perform set_config('test.health.org',o::text,true);
  perform set_config('test.health.other_org',ob::text,true);
  perform set_config('test.health.owner',u::text,true);
  insert into agents(id,organization_id,token_hash,status) values
    ('bb100000-0000-4000-8000-000000000001',o,'synthetic-hourly-1','online'),
    ('bb100000-0000-4000-8000-000000000002',o,'synthetic-hourly-2','offline'),
    ('bb100000-0000-4000-8000-000000000003',o,'synthetic-hourly-3','revoked');
  insert into locations(organization_id,name) values(o,'Main') returning id into l;
  insert into locations(organization_id,name) values(ob,'Other') returning id into lb;
  insert into rooms(id,organization_id,location_id,name) values
    ('bb200000-0000-4000-8000-000000000001',o,l,'Pantry'),
    ('bb200000-0000-4000-8000-000000000002',ob,lb,'Other pantry');
  perform set_config('request.jwt.claim.role','service_role',true);
  insert into cameras(id,organization_id,label,status,connection_type,room_id) values
    ('bb300000-0000-4000-8000-000000000001',o,'Pantry','paused','rtsp','bb200000-0000-4000-8000-000000000001'),
    ('bb300000-0000-4000-8000-000000000002',ob,'Other','paused','rtsp','bb200000-0000-4000-8000-000000000002'),
    ('bb300000-0000-4000-8000-000000000003',o,'Empty','paused','rtsp',null);
end $$;

select function_privs_are('public',fn,args,'anon',array[]::name[],fn||' denies anon')
 from (values ('camera_health_counters_valid',array['jsonb']),('camera_health_merge',array['jsonb','jsonb']),
 ('record_agent_health',array['uuid','uuid','jsonb','jsonb','jsonb']),('gemini_vision_daily_totals',array['timestamp with time zone','timestamp with time zone'])) f(fn,args);
select function_privs_are('public',fn,args,'authenticated',array[]::name[],fn||' denies members')
 from (values ('camera_health_counters_valid',array['jsonb']),('camera_health_merge',array['jsonb','jsonb']),
 ('record_agent_health',array['uuid','uuid','jsonb','jsonb','jsonb']),('gemini_vision_daily_totals',array['timestamp with time zone','timestamp with time zone'])) f(fn,args);
select function_privs_are('public',fn,args,'service_role',array['EXECUTE']::name[],fn||' permits service')
 from (values ('camera_health_counters_valid',array['jsonb']),('camera_health_merge',array['jsonb','jsonb']),
 ('record_agent_health',array['uuid','uuid','jsonb','jsonb','jsonb']),('gemini_vision_daily_totals',array['timestamp with time zone','timestamp with time zone'])) f(fn,args);

select test_set_auth_uid(current_setting('test.health.owner')::uuid);
select throws_ok(format('select * from public.%I',t),'42501',null,t||' denies member read')
 from unnest(array['agent_health_hourly','camera_health_hourly','agent_lifecycle_events']) t;
select throws_ok(format('insert into public.%I(id) values(gen_random_uuid())',t),'42501',null,t||' denies member insert')
 from unnest(array['agent_health_hourly','camera_health_hourly','agent_lifecycle_events']) t;
select throws_ok(format('update public.%I set organization_id=organization_id',t),'42501',null,t||' denies member update')
 from unnest(array['agent_health_hourly','camera_health_hourly','agent_lifecycle_events']) t;
reset role;
set local role anon;
select throws_ok(format('select * from public.%I',t),'42501',null,t||' denies anonymous read')
 from unnest(array['agent_health_hourly','camera_health_hourly','agent_lifecycle_events']) t;
select throws_ok(format('insert into public.%I(id) values(gen_random_uuid())',t),'42501',null,t||' denies anonymous insert')
 from unnest(array['agent_health_hourly','camera_health_hourly','agent_lifecycle_events']) t;
select throws_ok(format('update public.%I set organization_id=organization_id',t),'42501',null,t||' denies anonymous update')
 from unnest(array['agent_health_hourly','camera_health_hourly','agent_lifecycle_events']) t;
reset role;
set local role service_role;
select is(record_agent_health('bb100000-0000-4000-8000-000000000001',current_setting('test.health.org')::uuid,
 '{"frames":4,"max_frame_gap_ms_max":70}',jsonb_build_object('bb300000-0000-4000-8000-000000000001','{"frames":3,"max_frame_gap_ms_max":100}'::jsonb))->>'cameras_recorded','1','own camera recorded');
select lives_ok($$select record_agent_health('bb100000-0000-4000-8000-000000000001',current_setting('test.health.org')::uuid,
 '{"frames":6,"max_frame_gap_ms_max":50}',jsonb_build_object('bb300000-0000-4000-8000-000000000001','{"frames":5,"max_frame_gap_ms_max":60}'::jsonb))$$,'same hour upserts');
select is((select counters from agent_health_hourly where agent_id='bb100000-0000-4000-8000-000000000001'),
 '{"frames":10,"max_frame_gap_ms_max":70}'::jsonb,'agent counters sum and gauges use maximum');
select is((select counters from camera_health_hourly where camera_id='bb300000-0000-4000-8000-000000000001'),
 '{"frames":8,"max_frame_gap_ms_max":100}'::jsonb,'camera counters sum and gauges use maximum');
select is(record_agent_health('bb100000-0000-4000-8000-000000000001',current_setting('test.health.org')::uuid,null,
 jsonb_build_object('bb300000-0000-4000-8000-000000000002','{"frames":5}'::jsonb))->>'cameras_recorded','0','other tenant camera is skipped');
select is((select count(*) from camera_health_hourly where camera_id='bb300000-0000-4000-8000-000000000002'),0::bigint,'no cross-tenant row exists');
select throws_ok($$select record_agent_health('bb100000-0000-4000-8000-000000000001',current_setting('test.health.org')::uuid,
 '{"frames":1}', '{"bb300000-0000-4000-8000-000000000001":{"frames":1},"BB300000-0000-4000-8000-000000000001":{"frames":1}}')$$,
 '22023','invalid: duplicate camera counter id','duplicate UUID spellings fail validation before writes');
select is((select counters->>'frames' from agent_health_hourly where agent_id='bb100000-0000-4000-8000-000000000001'),
 '10','invalid camera data cannot partially update agent totals');
select throws_ok($$select record_agent_health('bb100000-0000-4000-8000-000000000001',current_setting('test.health.other_org')::uuid,'{"heartbeats":1}')$$,
 '42501','forbidden: agent not in organization','agent tenant mismatch refused');
select throws_ok($$select record_agent_health('bb100000-0000-4000-8000-000000000003',current_setting('test.health.org')::uuid,'{"heartbeats":1}')$$,
 '42501','forbidden: agent not in organization','revoked agent refused');
select throws_ok(format('select record_agent_health(%L::uuid,%L::uuid,%L::jsonb)',
 'bb100000-0000-4000-8000-000000000001',current_setting('test.health.org'),bad),'22023',null,'invalid counter map rejected: '||bad)
 from unnest(array['null','[]','{"Frames":1}','{"frames":-1}','{"frames":1.5}','{"frames":10000001}','{"frames":"1"}']) bad;
select throws_ok(format('select record_agent_health(%L::uuid,%L::uuid,%L::jsonb)',
 'bb100000-0000-4000-8000-000000000001',current_setting('test.health.org'),
 (select jsonb_object_agg('key_'||i,1) from generate_series(1,65) i)),'22023',null,'65 keys refused');
select throws_ok(format('select record_agent_health(%L::uuid,%L::uuid,null,%L::jsonb)',
 'bb100000-0000-4000-8000-000000000001',current_setting('test.health.org'),
 (select jsonb_object_agg(gen_random_uuid()::text,'{"frames":1}'::jsonb) from generate_series(1,26))),'22023',null,'26 cameras refused');
select throws_ok($$select record_agent_health('bb100000-0000-4000-8000-000000000001',current_setting('test.health.org')::uuid,null,'{"invalid":{"frames":1}}')$$,
 '22023',null,'camera UUID required');
select is(record_agent_health('bb100000-0000-4000-8000-000000000001',current_setting('test.health.org')::uuid,null,null,
 '{"kind":"started","run_id":"bb400000-0000-4000-8000-000000000001","previous_exit":{"kind":"crash","exit_code":3221225477},"agent_version":"0.3.18"}')->>'lifecycle_recorded','true','start event recorded');
select is(record_agent_health('bb100000-0000-4000-8000-000000000001',current_setting('test.health.org')::uuid,null,null,
 '{"kind":"started","run_id":"bb400000-0000-4000-8000-000000000001","previous_exit":{"kind":"unclean"}}')->>'lifecycle_recorded','false','lifecycle replay ignored');
select is((select count(*) from agent_lifecycle_events),1::bigint,'one lifecycle event per run and kind');
select throws_ok(format('select record_agent_health(%L::uuid,%L::uuid,null,null,%L::jsonb)',
 'bb100000-0000-4000-8000-000000000001',current_setting('test.health.org'),bad),'22023',null,'invalid lifecycle refused')
 from unnest(array['null','[]','{}',
 '{"kind":"unknown","run_id":"bb400000-0000-4000-8000-000000000001"}',
 '{"kind":"started","run_id":"bad"}',
 '{"kind":"stopped","run_id":"bb400000-0000-4000-8000-000000000001","reason":"crashed"}',
 '{"kind":"started","run_id":"bb400000-0000-4000-8000-000000000001","previous_exit":[]}'
 ]) bad;
select throws_ok($$update agents set last_stop_reason='crashed' where id='bb100000-0000-4000-8000-000000000001'$$,'23514',null,'stop reason constrained');
select lives_ok($$select record_agent_health('bb100000-0000-4000-8000-000000000002',current_setting('test.health.org')::uuid,'{"heartbeats":1}')$$,'offline agent may record final telemetry');

-- An accumulated map may have 128 keys; a new key must not discard the old history.
update agent_health_hourly set counters=(select jsonb_object_agg('key_'||i,1) from generate_series(1,128) i)
 where agent_id='bb100000-0000-4000-8000-000000000001';
select lives_ok($$select record_agent_health('bb100000-0000-4000-8000-000000000001',current_setting('test.health.org')::uuid,'{"extra":1}')$$,'129th merged key is skipped without aborting');
select is((select count(*) from agent_health_hourly h cross join lateral jsonb_object_keys(h.counters)
 where agent_id='bb100000-0000-4000-8000-000000000001'),128::bigint,'oversize merge retains previous map');

insert into ai_call_log(organization_id,model,provider,kind,occurred_at,cost_micros) values
 (current_setting('test.health.org')::uuid,'test','gemini','vision','2026-01-01 23:59:59+00',100),
 (current_setting('test.health.other_org')::uuid,'test','gemini','vision','2026-01-02 00:00:00+00',null),
 (current_setting('test.health.org')::uuid,'test','other','vision','2026-01-02 00:00:00+00',900),
 (current_setting('test.health.org')::uuid,'test','gemini','chat','2026-01-02 00:00:00+00',800);
set local timezone='America/New_York';
select results_eq($$select * from gemini_vision_daily_totals('2026-01-01 00:00:00+00','2026-01-03 00:00:00+00') order by day_utc$$,
 $$values ('2026-01-01'::date,1::bigint,0::bigint,100::bigint),('2026-01-02'::date,1::bigint,1::bigint,0::bigint)$$,
 'daily spend groups in UTC, filters provider and kind, and retains unpriced reads');
reset role;
select * from finish();
rollback;
