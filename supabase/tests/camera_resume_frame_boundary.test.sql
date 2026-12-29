\i supabase/tests/setup.sql
begin;
select no_plan();

do $$
declare
  v_org uuid; v_owner uuid; v_other_org uuid; v_other_owner uuid;
  v_staff uuid := gen_random_uuid(); v_building uuid; v_room uuid; v_agent uuid; v_camera uuid;
begin
  perform set_config('request.jwt.claim.role', 'service_role', true);
  select org_id, user_id into v_org, v_owner from test_make_camera_org('ResumeFrame');
  select org_id, user_id into v_other_org, v_other_owner from test_make_camera_org('ResumeFrameOther');
  perform set_config('test.resume.owner', v_owner::text, true);
  perform set_config('test.resume.other_owner', v_other_owner::text, true);
  perform set_config('test.resume.staff', v_staff::text, true);
  insert into auth.users(id, email) values (v_staff, 'resume-frame-staff@example.test');
  insert into public.users(id, organization_id, email, role)
    values (v_staff, v_org, 'resume-frame-staff@example.test', 'staff');
  insert into public.locations(organization_id, name)
    values (v_org, 'Building') returning id into v_building;
  insert into public.rooms(organization_id, location_id, name)
    values (v_org, v_building, 'Pantry') returning id into v_room;
  insert into public.agents(organization_id, token_hash, status)
    values (v_org, 'resume-frame-agent', 'online') returning id into v_agent;
  insert into public.cameras(organization_id, label, connection_type, status, agent_ref,
    room_id, last_seen_at, last_capture_failure_at, device_info,
    frame_egress_acknowledged_at, frame_egress_acknowledged_by)
    values (v_org, 'Resume camera', 'rtsp', 'paused', v_agent, v_room,
      '2026-10-07T16:15:22Z', '2026-10-07T14:54:00Z',
      '{"agent_identity":"mac:AA:BB","last_reported_at":"2026-10-07T16:15:00Z"}',
      '2026-10-06T11:00:00Z', v_owner)
    returning id into v_camera;
  perform set_config('test.resume.camera', v_camera::text, true);
  perform set_config('test.resume.original', (
    select (to_jsonb(c) - 'status' - 'device_info')::text
    from public.cameras c where id = v_camera
  ), true);
end $$;

select set_config('request.jwt.claim.role', 'authenticated', true);
select test_set_auth_uid(current_setting('test.resume.staff')::uuid);
select throws_ok($$select public.resume_camera_monitoring(current_setting('test.resume.camera')::uuid)$$,
  'P0001', 'forbidden: admin access required to resume cameras', 'staff cannot resume or stamp a marker');
select test_set_auth_uid(current_setting('test.resume.other_owner')::uuid);
select throws_ok($$select public.resume_camera_monitoring(current_setting('test.resume.camera')::uuid)$$,
  'P0001', 'forbidden: camera not found in org', 'another tenant cannot resume or stamp a marker');

select test_set_auth_uid(current_setting('test.resume.owner')::uuid);
select lives_ok($$select public.resume_camera_monitoring(current_setting('test.resume.camera')::uuid)$$,
  'the existing authorized resume atomically stores a freshness boundary');
select is((select status::text from public.cameras where id = current_setting('test.resume.camera')::uuid),
  'active', 'camera resumes through the guarded seam');
select ok((select (device_info->>'monitoring_resumed_at')::timestamptz >= transaction_timestamp()
  from public.cameras where id = current_setting('test.resume.camera')::uuid),
  'the resume marker is a fresh server timestamp');
select is((select to_jsonb(c) - 'status' - 'device_info' from public.cameras c
  where id = current_setting('test.resume.camera')::uuid), current_setting('test.resume.original')::jsonb,
  'owner, room, last frame, capture failure, consent and every other camera field remain unchanged');
select is((select device_info - 'monitoring_resumed_at' from public.cameras
  where id = current_setting('test.resume.camera')::uuid),
  '{"agent_identity":"mac:AA:BB","last_reported_at":"2026-10-07T16:15:00Z"}'::jsonb,
  'resume preserves discovery and hardware metadata');
select set_config('test.resume.first_marker', (select device_info->>'monitoring_resumed_at'
  from public.cameras where id = current_setting('test.resume.camera')::uuid), true);
select lives_ok($$select public.resume_camera_monitoring(current_setting('test.resume.camera')::uuid)$$,
  'retrying an already active resume remains idempotent');
select is((select device_info->>'monitoring_resumed_at' from public.cameras
  where id = current_setting('test.resume.camera')::uuid), current_setting('test.resume.first_marker'),
  'an idempotent active request does not invalidate fresh proof again');
update public.cameras set status = 'paused' where id = current_setting('test.resume.camera')::uuid;
select lives_ok($$select public.resume_camera_monitoring(current_setting('test.resume.camera')::uuid)$$,
  'a later genuine pause and resume succeeds');
select ok((select (device_info->>'monitoring_resumed_at')::timestamptz
    > current_setting('test.resume.first_marker')::timestamptz
  from public.cameras where id = current_setting('test.resume.camera')::uuid),
  'a later resume requires newer proof');
-- A genuine re-pause now records its own timestamp; historical frame/failure
-- evidence and ownership must still remain unchanged.
select is((select to_jsonb(c) - 'status' - 'device_info' - 'paused_at' from public.cameras c
  where id = current_setting('test.resume.camera')::uuid), current_setting('test.resume.original')::jsonb - 'paused_at',
  'repeated real resumes still preserve ownership and historical health evidence');

select set_config('test.resume.future_frame', (clock_timestamp() + interval '5 seconds')::text, true);
update public.cameras set status = 'paused',
  last_seen_at = current_setting('test.resume.future_frame')::timestamptz
  where id = current_setting('test.resume.camera')::uuid;
select lives_ok($$select public.resume_camera_monitoring(current_setting('test.resume.camera')::uuid)$$,
  'resume succeeds when the web receipt clock is five seconds ahead');
select ok((select (device_info->>'monitoring_resumed_at')::timestamptz >= last_seen_at
  from public.cameras where id = current_setting('test.resume.camera')::uuid),
  'a pre-resume frame cannot clear the boundary through clock skew');
select is((select last_seen_at from public.cameras where id = current_setting('test.resume.camera')::uuid),
  current_setting('test.resume.future_frame')::timestamptz,
  'clock skew does not rewrite historical frame or ownership evidence');
select set_config('test.resume.future_marker', (select device_info->>'monitoring_resumed_at'
  from public.cameras where id = current_setting('test.resume.camera')::uuid), true);
update public.cameras set status = 'paused' where id = current_setting('test.resume.camera')::uuid;
select lives_ok($$select public.resume_camera_monitoring(current_setting('test.resume.camera')::uuid)$$,
  'a quick second resume succeeds before the database clock catches up');
select ok((select (device_info->>'monitoring_resumed_at')::timestamptz
  > current_setting('test.resume.future_marker')::timestamptz
  from public.cameras where id = current_setting('test.resume.camera')::uuid),
  'a quick second resume has a distinct generation despite the same future frame');

update public.cameras set status = 'paused',
  device_info = device_info || '{"monitoring_resumed_at":"2026-02-30T12:00:00Z"}'::jsonb
  where id = current_setting('test.resume.camera')::uuid;
select lives_ok($$select public.resume_camera_monitoring(current_setting('test.resume.camera')::uuid)$$,
  'an impossible previous calendar date cannot prevent resume');
select ok((select isfinite((device_info->>'monitoring_resumed_at')::timestamptz)
  and (device_info->>'monitoring_resumed_at')::timestamptz >= last_seen_at
  from public.cameras where id = current_setting('test.resume.camera')::uuid),
  'malformed previous metadata is replaced with a finite safe boundary');
update public.cameras set status = 'paused',
  device_info = device_info || '{"monitoring_resumed_at":"infinity"}'::jsonb
  where id = current_setting('test.resume.camera')::uuid;
select lives_ok($$select public.resume_camera_monitoring(current_setting('test.resume.camera')::uuid)$$,
  'a nonfinite previous marker cannot prevent resume');
select ok((select isfinite((device_info->>'monitoring_resumed_at')::timestamptz)
  from public.cameras where id = current_setting('test.resume.camera')::uuid),
  'resume never carries forward a nonfinite marker');

select function_privs_are('public', 'resume_camera_monitoring', array['uuid'], 'anon', array[]::name[],
  'anonymous callers retain no execute permission');
select function_privs_are('public', 'resume_camera_monitoring', array['uuid'], 'authenticated', array['EXECUTE']::name[],
  'the existing authenticated function privilege is unchanged');
reset role;
select * from finish();
rollback;
