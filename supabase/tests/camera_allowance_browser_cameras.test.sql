\i supabase/tests/setup.sql
begin;
select no_plan();
select set_config('request.jwt.claim.role', 'service_role', true);

do $$ declare o uuid; u uuid; l uuid; r uuid;
begin
  select org_id, user_id into o, u from test_make_org('retired_camera_allowance');
  perform set_config('test.allowance.org', o::text, true);
  update organizations set billing_status='active' where id=o;
  perform sync_billing_entitlements(o, 'pro', 2);
  insert into locations(organization_id,name) values(o,'Building') returning id into l;
  insert into rooms(organization_id,location_id,name) values(o,l,'Supply') returning id into r;
  perform set_config('test.allowance.room', r::text, true);
  insert into cameras(id,organization_id,label,connection_type,status,room_id) values
    ('d7300000-0000-4000-8000-000000000001',o,'Old webcam','webcam','active',r),
    ('d7300000-0000-4000-8000-000000000002',o,'Old phone','phone','paused',r);
  insert into cameras(id,organization_id,label,connection_type,status) values
    ('d7300000-0000-4000-8000-000000000003',o,'Network one','rtsp','discovered'),
    ('d7300000-0000-4000-8000-000000000004',o,'Network two','rtsp','discovered');
  -- Build a legacy Starter state without bypassing any capacity trigger.
  perform sync_billing_entitlements(o, 'starter', 0, true);
end $$;

select lives_ok($$update cameras set status='paused'
  where id='d7300000-0000-4000-8000-000000000001'$$,
  'Starter may pause a retired active webcam');
select throws_ok($$update cameras set room_id=current_setting('test.allowance.room')::uuid
  where id='d7300000-0000-4000-8000-000000000003'$$,
  'P0001','forbidden: camera access requires an unexpired trial or paid Pro subscription',
  'Starter still cannot assign a network camera');
select lives_ok($$select sync_billing_entitlements(current_setting('test.allowance.org')::uuid,'pro',0)$$,
  'legacy webcam and phone assignments do not block upgrading to the included Pro slot');
select lives_ok($$update cameras set status='active'
  where id='d7300000-0000-4000-8000-000000000001'$$,
  'retired active status does not occupy the included slot');
select lives_ok($$update cameras set room_id=current_setting('test.allowance.room')::uuid,status='paused'
  where id='d7300000-0000-4000-8000-000000000003'$$,
  'a network camera can take the included slot beside legacy browser rows');
select throws_ok($$update cameras set room_id=current_setting('test.allowance.room')::uuid
  where id='d7300000-0000-4000-8000-000000000004'$$,
  'P0001','conflict: camera allowance reached. Disconnect an existing camera or review Settings > Billing',
  'a paused assigned network camera still blocks a second network camera');
select lives_ok($$insert into cameras(id,organization_id,label,connection_type,status,room_id)
  values('d7300000-0000-4000-8000-000000000005',current_setting('test.allowance.org')::uuid,
    'Another retired webcam','webcam','active',current_setting('test.allowance.room')::uuid)$$,
  'an active webcam insert bypasses a full network-camera allowance');
select lives_ok($$insert into cameras(id,organization_id,label,connection_type,status,room_id)
  values('d7300000-0000-4000-8000-000000000006',current_setting('test.allowance.org')::uuid,
    'Another retired phone','phone','active',current_setting('test.allowance.room')::uuid)$$,
  'an active phone insert bypasses a full network-camera allowance');
select is((select ai_included_micros from organizations where id=current_setting('test.allowance.org')::uuid),
  90000000::bigint,'retired browser rows and selected extras cannot add credit above the Pro plan level');
select throws_ok($$update cameras set connection_type='webcam'
  where id='d7300000-0000-4000-8000-000000000003'$$,
  'P0001','forbidden: camera connection type cannot change',
  'an assigned network camera cannot be relabeled to evade its slot');
select throws_ok($$update cameras set connection_type='phone'
  where id='d7300000-0000-4000-8000-000000000004'$$,
  'P0001','forbidden: camera connection type cannot change',
  'an unassigned discovery cannot evade the immutable-type guard either');
select throws_ok($$update cameras set connection_type='rtsp'
  where id='d7300000-0000-4000-8000-000000000001'$$,
  'P0001','forbidden: camera connection type cannot change',
  'a legacy webcam cannot become a network camera in place');
select throws_ok($$update cameras set connection_type='webcam'
  where id='d7300000-0000-4000-8000-000000000002'$$,
  'P0001','forbidden: camera connection type cannot change',
  'connection type remains immutable between retired types');
select lives_ok($$update cameras set connection_type='rtsp'
  where id='d7300000-0000-4000-8000-000000000003'$$,
  'writing the unchanged connection type remains valid');
select throws_ok($$update cameras set organization_id=gen_random_uuid()
  where id='d7300000-0000-4000-8000-000000000001'$$,
  'P0001','forbidden: camera organization cannot change',
  'the browser early return never permits changing its organization');
select throws_ok($$select sync_billing_entitlements(current_setting('test.allowance.org')::uuid,'starter',0)$$,
  'P0001','conflict: disconnect cameras above the new allowance before changing your plan',
  'the network assignment still blocks an ordinary downgrade');
select lives_ok($$update cameras set room_id=null,status='discovered'
  where id='d7300000-0000-4000-8000-000000000003'$$,
  'disconnecting the network camera frees its slot');
select lives_ok($$select sync_billing_entitlements(current_setting('test.allowance.org')::uuid,'starter',0)$$,
  'ordinary downgrade ignores the remaining retired assignments');
select is((select count(*) from cameras where organization_id=current_setting('test.allowance.org')::uuid
  and connection_type in ('webcam','phone') and room_id is not null),4::bigint,
  'retired rows and their room assignments are preserved');
select is((select status::text from cameras where id='d7300000-0000-4000-8000-000000000001'),
  'active','billing changes leave the legacy camera status untouched');
select is((select ai_included_micros from organizations where id=current_setting('test.allowance.org')::uuid),
  10000000::bigint,'browser exclusion leaves Starter AI credit unchanged');
select function_privs_are('public','guard_camera_plan_capacity',array[]::text[],
  'anon',array[]::name[],'anonymous callers cannot execute the camera trigger');
select function_privs_are('public','guard_camera_plan_capacity',array[]::text[],
  'authenticated',array[]::name[],'members cannot execute the camera trigger');
select function_privs_are('public','guard_billing_plan_entitlements',array[]::text[],
  'anon',array[]::name[],'anonymous callers cannot execute the billing trigger');
select function_privs_are('public','guard_billing_plan_entitlements',array[]::text[],
  'authenticated',array[]::name[],'members cannot execute the billing trigger');
select * from finish();
rollback;
