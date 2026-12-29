\i supabase/tests/setup.sql
begin;
select no_plan();

select has_column('public', 'cameras', 'last_capture_failure_at',
  'cameras retain the latest capture failure separately from a good frame');
select col_type_is('public', 'cameras', 'last_capture_failure_at', 'timestamp with time zone',
  'capture failure timestamps retain their time zone');
select col_is_null('public', 'cameras', 'last_capture_failure_at',
  'cameras without a reported failure remain valid');
select col_hasnt_default('public', 'cameras', 'last_capture_failure_at',
  'creating a camera does not invent a capture failure');
select ok((select relrowsecurity from pg_class where oid = 'public.cameras'::regclass),
  'camera RLS remains enabled');
select ok(has_column_privilege('service_role', 'public.cameras', 'last_capture_failure_at', 'UPDATE'),
  'the trusted service writer has access to the new timestamp');
select ok((
  select bool_and(
    has_column_privilege(role_name, 'public.cameras', 'last_capture_failure_at', privilege)
      = has_column_privilege(role_name, 'public.cameras', 'last_seen_at', privilege)
  )
  from unnest(array['anon', 'authenticated', 'service_role']) as roles(role_name)
  cross join unnest(array['SELECT', 'UPDATE']) as privileges(privilege)
), 'capture failure and last good frame keep the same existing column privileges');

do $$
declare
  v_org uuid; v_owner uuid; v_other_org uuid; v_other_owner uuid;
  v_building uuid; v_room uuid; v_agent uuid; v_camera uuid;
  v_staff uuid := gen_random_uuid();
begin
  perform set_config('request.jwt.claim.role', 'service_role', true);
  select org_id, user_id into v_org, v_owner from test_make_camera_org('CaptureFailure');
  select org_id, user_id into v_other_org, v_other_owner from test_make_camera_org('CaptureFailureOther');
  perform set_config('test.capture.org', v_org::text, true);
  perform set_config('test.capture.owner', v_owner::text, true);
  perform set_config('test.capture.other_owner', v_other_owner::text, true);
  perform set_config('test.capture.staff', v_staff::text, true);
  insert into auth.users(id, email) values (v_staff, 'capture-failure-staff@example.test');
  insert into public.users(id, organization_id, email, role)
    values (v_staff, v_org, 'capture-failure-staff@example.test', 'staff');
  insert into public.locations(organization_id, name)
    values (v_org, 'Building') returning id into v_building;
  insert into public.rooms(organization_id, location_id, name)
    values (v_org, v_building, 'Pantry') returning id into v_room;
  insert into public.agents(organization_id, token_hash, status)
    values (v_org, 'capture-failure-agent', 'online') returning id into v_agent;
  perform set_config('test.capture.agent', v_agent::text, true);

  -- Existing clients omit the new nullable column. Preserve every prior field.
  insert into public.cameras(organization_id, label, connection_type, status, agent_ref,
    room_id, last_seen_at, frame_egress_acknowledged_at, frame_egress_acknowledged_by)
    values (v_org, 'Capture camera', 'rtsp', 'active', v_agent, v_room,
      '2026-10-06T12:00:00Z', '2026-10-06T11:00:00Z', v_owner)
    returning id into v_camera;
  perform set_config('test.capture.camera', v_camera::text, true);
  perform set_config('test.capture.original', (
    select (to_jsonb(c) - 'last_capture_failure_at')::text
    from public.cameras c where id = v_camera
  ), true);
  insert into public.cameras(organization_id, label, connection_type, status)
    values (v_other_org, 'Other camera', 'rtsp', 'discovered') returning id into v_camera;
  perform set_config('test.capture.other_camera', v_camera::text, true);
end $$;

select is((select count(*)::integer from public.cameras
  where id in (current_setting('test.capture.camera')::uuid, current_setting('test.capture.other_camera')::uuid)
    and last_capture_failure_at is null), 2,
  'old-style camera inserts leave both existing camera states without a failure');

-- The bare CI stub lacks Supabase's service-role BYPASSRLS. Emulate the real
-- service role only inside this rolled-back transaction; change no application ACL.
alter role service_role bypassrls;
set local role service_role;
select lives_ok($$update public.cameras set last_capture_failure_at = '2026-10-06T12:01:00Z'
  where id = current_setting('test.capture.camera')::uuid
    and organization_id = current_setting('test.capture.org')::uuid
    and agent_ref = current_setting('test.capture.agent')::uuid
    and status = 'active' and connection_type = 'rtsp'$$,
  'the service role can record an owned active RTSP failure');
select is((select last_capture_failure_at from public.cameras
  where id = current_setting('test.capture.camera')::uuid), '2026-10-06T12:01:00Z'::timestamptz,
  'the service timestamp is stored');
select is((select to_jsonb(c) - 'last_capture_failure_at' from public.cameras c
  where id = current_setting('test.capture.camera')::uuid), current_setting('test.capture.original')::jsonb,
  'a failure leaves last_seen_at, ownership, status, room and all other camera fields untouched');
select is((select last_capture_failure_at from public.cameras
  where id = current_setting('test.capture.other_camera')::uuid), null::timestamptz,
  'a scoped failure write does not alter the other camera');
update public.cameras set last_seen_at = '2026-10-06T12:02:00Z'
  where id = current_setting('test.capture.camera')::uuid;
select ok((select last_seen_at = '2026-10-06T12:02:00Z'::timestamptz
    and last_capture_failure_at = '2026-10-06T12:01:00Z'::timestamptz
    and status = 'active' and agent_ref = current_setting('test.capture.agent')::uuid
  from public.cameras where id = current_setting('test.capture.camera')::uuid),
  'a fresh good frame can supersede failure evidence without losing it or changing ownership');

reset role;
select set_config('request.jwt.claim.role', 'authenticated', true);
select test_set_auth_uid(current_setting('test.capture.other_owner')::uuid);
select is((select count(*)::integer from public.cameras
  where id = current_setting('test.capture.camera')::uuid), 0,
  'another tenant cannot read capture failure evidence');
with changed as (
  update public.cameras set last_capture_failure_at = null
  where id = current_setting('test.capture.camera')::uuid returning id
)
select is((select count(*)::integer from changed), 0,
  'another tenant cannot alter the capture failure timestamp');

select test_set_auth_uid(current_setting('test.capture.staff')::uuid);
select is((select last_capture_failure_at from public.cameras
  where id = current_setting('test.capture.camera')::uuid), '2026-10-06T12:01:00Z'::timestamptz,
  'staff can read their own camera capture health');
with changed as (
  update public.cameras set last_capture_failure_at = null
  where id = current_setting('test.capture.camera')::uuid returning id
)
select is((select count(*)::integer from changed), 0,
  'staff cannot alter capture failure evidence through direct DML');

select test_set_auth_uid(current_setting('test.capture.owner')::uuid);
with changed as (
  update public.cameras set last_capture_failure_at = null
  where id = current_setting('test.capture.camera')::uuid returning id
)
select is((select count(*)::integer from changed), 1,
  'the existing own-tenant admin update permission remains unchanged');
select is((select last_capture_failure_at from public.cameras
  where id = current_setting('test.capture.camera')::uuid), null::timestamptz,
  'the nullable timestamp can be cleared without changing camera activation');

reset role;
select set_config('request.jwt.claim.role', 'anon', true);
set local role anon;
select is((select count(*)::integer from public.cameras
  where id = current_setting('test.capture.camera')::uuid), 0,
  'anonymous callers cannot read camera capture health');
with changed as (
  update public.cameras set last_capture_failure_at = '2026-10-06T12:03:00Z'
  where id = current_setting('test.capture.camera')::uuid returning id
)
select is((select count(*)::integer from changed), 0,
  'anonymous callers cannot alter camera capture health');

reset role;
select * from finish();
rollback;
