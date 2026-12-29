\i supabase/tests/setup.sql
begin;
select no_plan();

select has_column('public', 'cameras', 'last_capture_failure_reason',
  'cameras retain an allowlisted capture failure reason');
select col_type_is('public', 'cameras', 'last_capture_failure_reason', 'text',
  'the optional reason is text');
select col_is_null('public', 'cameras', 'last_capture_failure_reason',
  'legacy and unspecified failures have no reason');
select col_hasnt_default('public', 'cameras', 'last_capture_failure_reason',
  'creating a camera does not invent a login refusal');
select has_check('public', 'cameras',
  'camera failure reasons have a database allowlist');
select ok((select relrowsecurity from pg_class where oid = 'public.cameras'::regclass),
  'camera RLS remains enabled');
select ok((
  select bool_and(
    has_column_privilege(role_name, 'public.cameras', 'last_capture_failure_reason', privilege)
      = has_column_privilege(role_name, 'public.cameras', 'last_capture_failure_at', privilege)
  )
  from unnest(array['anon', 'authenticated', 'service_role']) as roles(role_name)
  cross join unnest(array['SELECT', 'UPDATE']) as privileges(privilege)
), 'failure reason and timestamp retain the same existing privileges');

do $$
declare
  v_org uuid; v_owner uuid; v_other_org uuid; v_other_owner uuid;
  v_building uuid; v_room uuid; v_agent uuid; v_camera uuid;
  v_staff uuid := gen_random_uuid();
begin
  perform set_config('request.jwt.claim.role', 'service_role', true);
  select org_id, user_id into v_org, v_owner from test_make_camera_org('CaptureReason');
  select org_id, user_id into v_other_org, v_other_owner from test_make_camera_org('CaptureReasonOther');
  perform set_config('test.capture_reason.org', v_org::text, true);
  perform set_config('test.capture_reason.owner', v_owner::text, true);
  perform set_config('test.capture_reason.other_owner', v_other_owner::text, true);
  perform set_config('test.capture_reason.staff', v_staff::text, true);
  insert into auth.users(id, email) values (v_staff, 'capture-reason-staff@example.test');
  insert into public.users(id, organization_id, email, role)
    values (v_staff, v_org, 'capture-reason-staff@example.test', 'staff');
  insert into public.locations(organization_id, name)
    values (v_org, 'Building') returning id into v_building;
  insert into public.rooms(organization_id, location_id, name)
    values (v_org, v_building, 'Pantry') returning id into v_room;
  insert into public.agents(organization_id, token_hash, status)
    values (v_org, 'capture-reason-agent', 'online') returning id into v_agent;
  perform set_config('test.capture_reason.agent', v_agent::text, true);

  insert into public.cameras(organization_id, label, connection_type, status, agent_ref,
    room_id, last_seen_at, frame_egress_acknowledged_at, frame_egress_acknowledged_by)
    values (v_org, 'Capture camera', 'rtsp', 'active', v_agent, v_room,
      '2026-10-08T12:00:00Z', '2026-10-08T11:00:00Z', v_owner)
    returning id into v_camera;
  perform set_config('test.capture_reason.camera', v_camera::text, true);
  perform set_config('test.capture_reason.original', (
    select (to_jsonb(c) - 'last_capture_failure_at' - 'last_capture_failure_reason')::text
    from public.cameras c where id = v_camera
  ), true);
  insert into public.cameras(organization_id, label, connection_type, status)
    values (v_other_org, 'Other camera', 'rtsp', 'discovered') returning id into v_camera;
  perform set_config('test.capture_reason.other_camera', v_camera::text, true);
end $$;

select is((select count(*)::integer from public.cameras
  where id in (current_setting('test.capture_reason.camera')::uuid,
    current_setting('test.capture_reason.other_camera')::uuid)
    and last_capture_failure_reason is null), 2,
  'old-style camera inserts leave failure reasons null');

-- Match Supabase service-role BYPASSRLS in the bare CI database, transactionally.
alter role service_role bypassrls;
set local role service_role;
select lives_ok($$update public.cameras
  set last_capture_failure_at = '2026-10-08T12:01:00Z',
      last_capture_failure_reason = 'login_rejected'
  where id = current_setting('test.capture_reason.camera')::uuid
    and organization_id = current_setting('test.capture_reason.org')::uuid
    and agent_ref = current_setting('test.capture_reason.agent')::uuid
    and status = 'active' and connection_type = 'rtsp'$$,
  'the service writer can store failure time and allowlisted reason together');
select ok((select last_capture_failure_at = '2026-10-08T12:01:00Z'::timestamptz
    and last_capture_failure_reason = 'login_rejected'
  from public.cameras where id = current_setting('test.capture_reason.camera')::uuid),
  'the failure timestamp and reason are both stored');
select is((select to_jsonb(c) - 'last_capture_failure_at' - 'last_capture_failure_reason'
  from public.cameras c where id = current_setting('test.capture_reason.camera')::uuid),
  current_setting('test.capture_reason.original')::jsonb,
  'failure reporting preserves every other camera field, including owner, room and last frame');
select is((select last_capture_failure_reason from public.cameras
  where id = current_setting('test.capture_reason.other_camera')::uuid), null::text,
  'a scoped failure write leaves the other camera unchanged');
select throws_ok($$update public.cameras set last_capture_failure_reason = 'stream_unavailable'
  where id = current_setting('test.capture_reason.camera')::uuid$$,
  '23514', 'new row for relation "cameras" violates check constraint "cameras_capture_failure_reason_check"',
  'unallowlisted reasons are rejected');
select throws_ok($$update public.cameras set last_capture_failure_reason = ''
  where id = current_setting('test.capture_reason.camera')::uuid$$,
  '23514', 'new row for relation "cameras" violates check constraint "cameras_capture_failure_reason_check"',
  'empty text cannot stand in for an unspecified reason');
select lives_ok($$update public.cameras
  set last_capture_failure_at = '2026-10-08T12:02:00Z', last_capture_failure_reason = null
  where id = current_setting('test.capture_reason.camera')::uuid$$,
  'an old Helper or generic failure can clear a previous login reason');
select ok((select last_capture_failure_at = '2026-10-08T12:02:00Z'::timestamptz
    and last_capture_failure_reason is null
  from public.cameras where id = current_setting('test.capture_reason.camera')::uuid),
  'the newer unspecified failure retains its timestamp without stale authentication guidance');
update public.cameras set last_capture_failure_reason = 'login_rejected'
  where id = current_setting('test.capture_reason.camera')::uuid;

reset role;
select set_config('request.jwt.claim.role', 'authenticated', true);
select test_set_auth_uid(current_setting('test.capture_reason.other_owner')::uuid);
select is((select count(*)::integer from public.cameras
  where id = current_setting('test.capture_reason.camera')::uuid), 0,
  'another tenant cannot read capture failure evidence');
with changed as (
  update public.cameras set last_capture_failure_reason = null
  where id = current_setting('test.capture_reason.camera')::uuid returning id
)
select is((select count(*)::integer from changed), 0,
  'another tenant cannot alter the capture failure reason');

select test_set_auth_uid(current_setting('test.capture_reason.staff')::uuid);
select is((select last_capture_failure_reason from public.cameras
  where id = current_setting('test.capture_reason.camera')::uuid), 'login_rejected',
  'staff can read their own camera capture health');
with changed as (
  update public.cameras set last_capture_failure_reason = null
  where id = current_setting('test.capture_reason.camera')::uuid returning id
)
select is((select count(*)::integer from changed), 0,
  'staff cannot alter capture failure evidence directly');

select test_set_auth_uid(current_setting('test.capture_reason.owner')::uuid);
with changed as (
  update public.cameras set last_capture_failure_reason = null
  where id = current_setting('test.capture_reason.camera')::uuid returning id
)
select is((select count(*)::integer from changed), 1,
  'the existing own-tenant admin update permission remains unchanged');
select is((select last_capture_failure_reason from public.cameras
  where id = current_setting('test.capture_reason.camera')::uuid), null::text,
  'the owner can clear the nullable reason without changing camera activation');

reset role;
select set_config('request.jwt.claim.role', 'anon', true);
set local role anon;
select is((select count(*)::integer from public.cameras
  where id = current_setting('test.capture_reason.camera')::uuid), 0,
  'anonymous callers cannot read camera capture health');
with changed as (
  update public.cameras set last_capture_failure_reason = 'login_rejected'
  where id = current_setting('test.capture_reason.camera')::uuid returning id
)
select is((select count(*)::integer from changed), 0,
  'anonymous callers cannot alter camera capture health');

reset role;
select * from finish();
rollback;
