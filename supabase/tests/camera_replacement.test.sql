\i supabase/tests/setup.sql
begin;
select no_plan();

do $$ declare org_a uuid; owner_a uuid; org_b uuid; owner_b uuid; begin
  perform set_config('request.jwt.claim.role', 'service_role', true);
  select org_id, user_id into org_a, owner_a from test_make_camera_org('replacement_a');
  select org_id, user_id into org_b, owner_b from test_make_camera_org('replacement_b');
  perform set_config('test.replacement_owner', owner_a::text, true);
  perform set_config('test.replacement_other_owner', owner_b::text, true);
  insert into locations(id, organization_id, name) values
    ('b9200000-0000-4000-8000-000000000001',org_a,'Building');
  insert into agents(id, organization_id, token_hash, status) values
    ('b9300000-0000-4000-8000-000000000001',org_a,'replacement-test','online'),
    ('b9300000-0000-4000-8000-000000000002',org_a,null,'expired');
  insert into cameras(id, organization_id, label, connection_type, status, agent_ref,
    frame_egress_acknowledged_at, frame_egress_acknowledged_by) values
    ('b9400000-0000-4000-8000-000000000001',org_a,'Old','rtsp','active','b9300000-0000-4000-8000-000000000001',now(),owner_a),
    ('b9400000-0000-4000-8000-000000000002',org_a,'New','rtsp','discovered','b9300000-0000-4000-8000-000000000001',null,null),
    ('b9400000-0000-4000-8000-000000000003',org_a,'Revoked','rtsp','discovered','b9300000-0000-4000-8000-000000000002',null,null),
    ('b9400000-0000-4000-8000-000000000004',org_a,'Unpaired','rtsp','discovered',null,null,null);
  insert into rooms (id, organization_id, location_id, name) values
    ('b9500000-0000-4000-8000-000000000001', org_a, 'b9200000-0000-4000-8000-000000000001', 'Pantry'),
    ('b9500000-0000-4000-8000-000000000002', org_a, 'b9200000-0000-4000-8000-000000000001', 'Receiving');
  update public.cameras set room_id='b9500000-0000-4000-8000-000000000001' where id='b9400000-0000-4000-8000-000000000001';
end $$;
select set_config('request.jwt.claim.role','authenticated',true);

select function_privs_are('public','replace_camera_for_room',
  array['uuid','uuid','text','boolean','uuid'],'anon',array[]::name[],
  'anonymous users cannot replace cameras');
select ok(not exists(select 1 from pg_proc p cross join lateral aclexplode(p.proacl) a
  where p.oid='public.replace_camera_for_room(uuid,uuid,text,boolean,uuid)'::regprocedure and a.grantee=0),
  'replacement has no PUBLIC grant');

-- Every failed call below must preserve this real, active assignment.
create function pg_temp.assert_old_camera() returns setof text language sql as $$
  select is((select id from cameras where room_id='b9500000-0000-4000-8000-000000000001'),
    'b9400000-0000-4000-8000-000000000001'::uuid,'failed replacement retains the old assignment')
  union all
  select is((select status::text from cameras where id='b9400000-0000-4000-8000-000000000001'),
    'active','failed replacement retains old monitoring');
$$;

select test_set_auth_uid(current_setting('test.replacement_owner')::uuid);
select throws_ok($$select replace_camera_for_room('b9400000-0000-4000-8000-000000000002',
  'b9500000-0000-4000-8000-000000000001','',true,'b9400000-0000-4000-8000-000000000001')$$,
  'P0001','invalid: camera name required','activation failure rolls back the preceding detach');
select * from pg_temp.assert_old_camera();
select throws_ok($$select replace_camera_for_room('b9400000-0000-4000-8000-000000000002',
  'b9500000-0000-4000-8000-000000000001','New',false,'b9400000-0000-4000-8000-000000000001')$$,
  'P0001','invalid: hosted frame processing must be acknowledged','replacement preserves activation consent gate');
select * from pg_temp.assert_old_camera();
select throws_ok($$select replace_camera_for_room('b9400000-0000-4000-8000-000000000003',
  'b9500000-0000-4000-8000-000000000001','New',true,'b9400000-0000-4000-8000-000000000001')$$,
  'P0001','forbidden: camera helper is not paired to this organization','revoked owner cannot activate');
select * from pg_temp.assert_old_camera();
select throws_ok($$select replace_camera_for_room('b9400000-0000-4000-8000-000000000004',
  'b9500000-0000-4000-8000-000000000001','New',true,'b9400000-0000-4000-8000-000000000001')$$,
  'P0001','forbidden: camera helper is not paired to this organization','unpaired camera cannot activate');
select * from pg_temp.assert_old_camera();
select throws_ok($$select replace_camera_for_room('b9400000-0000-4000-8000-000000000002',
  'b9500000-0000-4000-8000-000000000001','New',true,'b9400000-0000-4000-8000-000000000003')$$,
  'P0001','conflict: camera assignment changed; reopen camera setup','stale confirmation cannot detach a newer assignment');
select * from pg_temp.assert_old_camera();
select throws_ok($$select replace_camera_for_room('b9400000-0000-4000-8000-000000000002',
  'b9500000-0000-4000-8000-000000000001','New',true,null)$$,
  'P0001','invalid: the previous camera is required','expected old camera is mandatory');

select test_set_auth_uid(current_setting('test.replacement_other_owner')::uuid);
select throws_ok($$select replace_camera_for_room('b9400000-0000-4000-8000-000000000002',
  'b9500000-0000-4000-8000-000000000001','New',true,'b9400000-0000-4000-8000-000000000001')$$,
  'P0001','forbidden: room not found in org','cross-tenant replacement is denied');
set local role postgres;
select * from pg_temp.assert_old_camera();
select set_config('request.jwt.claim.role','service_role',true);
update users set role='staff' where id=current_setting('test.replacement_other_owner')::uuid;
select set_config('request.jwt.claim.role','authenticated',true);
select test_set_auth_uid(current_setting('test.replacement_other_owner')::uuid);
select throws_ok($$select replace_camera_for_room('b9400000-0000-4000-8000-000000000002',
  'b9500000-0000-4000-8000-000000000001','New',true,'b9400000-0000-4000-8000-000000000001')$$,
  'P0001','forbidden: admin access required to replace cameras','staff cannot replace cameras');

select test_set_auth_uid(current_setting('test.replacement_owner')::uuid);
select lives_ok($$select replace_camera_for_room('b9400000-0000-4000-8000-000000000002',
  'b9500000-0000-4000-8000-000000000001','New',true,'b9400000-0000-4000-8000-000000000001')$$,
  'confirmed replacement succeeds');
select is((select id from cameras where room_id='b9500000-0000-4000-8000-000000000001'),
  'b9400000-0000-4000-8000-000000000002'::uuid,'room watches the new camera');
select is((select status::text from cameras where id='b9400000-0000-4000-8000-000000000001'),'paused','old camera is paused on success');
select is((select status::text from cameras where id='b9400000-0000-4000-8000-000000000002'),'active','new camera is active');
select lives_ok($$select replace_camera_for_room('b9400000-0000-4000-8000-000000000002',
  'b9500000-0000-4000-8000-000000000001','New',true,'b9400000-0000-4000-8000-000000000001')$$,
  'lost-response retry keeps its successful replacement');
select is((select status::text from cameras where id='b9400000-0000-4000-8000-000000000002'),'active','retry does not pause its own camera');
select throws_ok($$select activate_camera_for_room('b9400000-0000-4000-8000-000000000001',
  'b9500000-0000-4000-8000-000000000001','Old',true)$$,
  'P0001','conflict: Pantry already has a camera. Replace it or choose another room.',
  'ordinary activation cannot add a second camera to the room (PM-554)');
select is((select room_id from cameras where id='b9400000-0000-4000-8000-000000000001'),null::uuid,
  'the refused camera stays unassigned');

-- Reserved rooms cannot have a current camera under the existing CHECK;
-- replacement must not use an expected camera from another room to bypass it.
select throws_ok($$select replace_camera_for_room('b9400000-0000-4000-8000-000000000001',
  'b9500000-0000-4000-8000-000000000002','Old',true,'b9400000-0000-4000-8000-000000000002')$$,
  'P0001','conflict: camera assignment changed; reopen camera setup','reserved rooms remain protected');
select is((select id from cameras where room_id='b9500000-0000-4000-8000-000000000002'),
  null::uuid,'reserved room stays unassigned');
select * from finish();
rollback;
