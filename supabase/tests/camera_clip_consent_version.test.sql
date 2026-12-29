\i supabase/tests/setup.sql
begin;
select no_plan();

select has_column('public', 'cameras', 'frame_egress_consent_version',
  'camera consent records the notice version');
select ok(exists(select 1 from pg_constraint
  where conrelid='public.cameras'::regclass
    and conname='cameras_frame_egress_consent_version_format' and contype='c'),
  'version has its own format check');
select has_function('public', 'record_camera_clip_consent', array['uuid', 'text'],
  'consent has one guarded writer');

do $$
declare o uuid; u uuid; other_o uuid; other_u uuid; staff uuid; manager uuid;
begin
  perform set_config('request.jwt.claim.role', 'service_role', true);
  select org_id, user_id into o, u from test_make_camera_org('consent_a');
  select org_id, user_id into other_o, other_u from test_make_camera_org('consent_b');
  staff := gen_random_uuid();
  manager := gen_random_uuid();
  insert into auth.users(id, email) values
    (staff, 'consent-staff@example.test'), (manager, 'consent-manager@example.test');
  insert into users(id, organization_id, email, name, role) values
    (staff, o, 'consent-staff@example.test', 'Staff', 'staff'),
    (manager, o, 'consent-manager@example.test', 'Manager', 'manager');
  perform set_config('test.consent.owner', u::text, true);
  perform set_config('test.consent.other_owner', other_u::text, true);
  perform set_config('test.consent.staff', staff::text, true);
  perform set_config('test.consent.manager', manager::text, true);
  perform set_config('test.consent.org', o::text, true);
  insert into locations(id, organization_id, name)
    values('b8200000-0000-4000-8000-000000000001', o, 'Building');
  insert into rooms(id, organization_id, location_id, name)
    values('b8500000-0000-4000-8000-000000000001', o,
      'b8200000-0000-4000-8000-000000000001', 'Pantry');
  insert into agents(id, organization_id, token_hash, status)
    values('b8300000-0000-4000-8000-000000000001', o, 'consent-test', 'online');
  insert into cameras(id, organization_id, label, connection_type, status, agent_ref,
    frame_egress_acknowledged_at, frame_egress_acknowledged_by) values
    ('b8400000-0000-4000-8000-000000000001', o, 'Active', 'rtsp', 'active',
      'b8300000-0000-4000-8000-000000000001', now() - interval '1 day', u),
    ('b8400000-0000-4000-8000-000000000002', o, 'Paused', 'rtsp', 'paused',
      'b8300000-0000-4000-8000-000000000001', now() - interval '1 day', u),
    ('b8400000-0000-4000-8000-000000000003', o, 'Discovered', 'rtsp', 'discovered',
      'b8300000-0000-4000-8000-000000000001', null, null),
    ('b8400000-0000-4000-8000-000000000004', o, 'Retired', 'webcam', 'paused',
      null, null, null);
  -- Retained history makes removal preserve the paused camera row.
  insert into camera_events(organization_id, camera_id, status, triggered_at)
    values(o, 'b8400000-0000-4000-8000-000000000002', 'rejected', now());
end $$;

select is((select count(*) from cameras where organization_id =
  current_setting('test.consent.org')::uuid and frame_egress_consent_version is not null),
  0::bigint, 'old stamps never acquire a consent version automatically');
select throws_ok($$update cameras set frame_egress_consent_version='Bad Version!'
  where id='b8400000-0000-4000-8000-000000000001'$$,
  '23514', null, 'service writes still obey the version format');

select function_privs_are('public', 'record_camera_clip_consent',
  array['uuid','text'], 'anon', array[]::name[], 'anonymous cannot confirm');
select function_privs_are('public', 'record_camera_clip_consent',
  array['uuid','text'], 'authenticated', array['EXECUTE']::name[], 'authenticated may enter guarded RPC');
select ok(not exists(select 1 from pg_proc p cross join lateral aclexplode(p.proacl) a
  where p.oid='public.record_camera_clip_consent(uuid,text)'::regprocedure and a.grantee=0),
  'consent writer has no PUBLIC grant');
select function_privs_are('public', 'guard_camera_activation', array[]::text[],
  'anon', array[]::name[], 'anonymous cannot execute trigger function');
select function_privs_are('public', 'guard_camera_activation', array[]::text[],
  'authenticated', array[]::name[], 'authenticated cannot execute trigger function');
select ok(not exists(select 1 from pg_proc p cross join lateral aclexplode(p.proacl) a
  where p.oid='public.guard_camera_activation()'::regprocedure and a.grantee=0),
  'activation trigger has no PUBLIC grant');

select set_config('request.jwt.claim.role', 'authenticated', true);
select test_set_auth_uid(current_setting('test.consent.owner')::uuid);
select lives_ok($$select record_camera_clip_consent(
  'b8400000-0000-4000-8000-000000000001', 'clips-gemini-2026-10')$$,
  'owner confirms active network camera');
select is((select frame_egress_consent_version from cameras
  where id='b8400000-0000-4000-8000-000000000001'), 'clips-gemini-2026-10',
  'exact version stored');
select is((select frame_egress_acknowledged_at from cameras
  where id='b8400000-0000-4000-8000-000000000001'), now(), 'database owns timestamp');
select is((select frame_egress_acknowledged_by from cameras
  where id='b8400000-0000-4000-8000-000000000001'),
  current_setting('test.consent.owner')::uuid, 'authenticated actor stored');
select is((select count(*) from audit_log where target_id='b8400000-0000-4000-8000-000000000001'
  and metadata @> '{"operation":"clip_consent","consent_version":"clips-gemini-2026-10"}'),
  1::bigint, 'confirmation has exactly one audit row');
-- Simulate a confirmation from an earlier transaction so a retry that rewrites
-- now() would fail even though this suite itself runs in one transaction.
reset role;
select set_config('request.jwt.claim.role', 'service_role', true);
update cameras set frame_egress_acknowledged_at = now() - interval '1 hour'
  where id='b8400000-0000-4000-8000-000000000001';
select set_config('request.jwt.claim.role', 'authenticated', true);
select test_set_auth_uid(current_setting('test.consent.owner')::uuid);
select is(record_camera_clip_consent('b8400000-0000-4000-8000-000000000001',
  'clips-gemini-2026-10')->>'camera_id', 'b8400000-0000-4000-8000-000000000001',
  'retry returns the camera receipt');
select is((select count(*) from audit_log where target_id='b8400000-0000-4000-8000-000000000001'
  and metadata->>'operation'='clip_consent'), 1::bigint, 'retry adds no duplicate audit');
select is((select frame_egress_acknowledged_at from cameras
  where id='b8400000-0000-4000-8000-000000000001'), now() - interval '1 hour', 'retry preserves acknowledgement time');

select throws_ok($$update cameras set frame_egress_consent_version='clips-other-1'
  where id='b8400000-0000-4000-8000-000000000001'$$, 'P0001',
  'forbidden: camera activation must use the camera setup workflow',
  'direct version update is forbidden even after RPC in same transaction');
select throws_ok($$update cameras set frame_egress_consent_version=null
  where id='b8400000-0000-4000-8000-000000000001'$$, 'P0001',
  'forbidden: camera activation must use the camera setup workflow',
  'direct version clearing is also forbidden');
select throws_ok($$select record_camera_clip_consent(
  'b8400000-0000-4000-8000-000000000001', null)$$, 'P0001',
  'invalid: unknown camera clip notice version', 'null notice refused');
select throws_ok($$select record_camera_clip_consent(
  'b8400000-0000-4000-8000-000000000001', 'Bad Version!')$$, 'P0001',
  'invalid: unknown camera clip notice version', 'malformed notice refused');
select throws_ok($$select record_camera_clip_consent(
  'b8400000-0000-4000-8000-000000000003', 'clips-gemini-2026-10')$$, 'P0001',
  'conflict: finish camera setup first', 'discovered camera cannot skip setup');
select throws_ok($$select record_camera_clip_consent(
  'b8400000-0000-4000-8000-000000000004', 'clips-gemini-2026-10')$$, 'P0001',
  'conflict: this camera does not send clips', 'retired browser camera cannot consent');

select lives_ok($$insert into cameras(id, organization_id, label, connection_type, status,
  frame_egress_consent_version) values('b8400000-0000-4000-8000-000000000005',
  current_setting('test.consent.org')::uuid, 'Inserted', 'rtsp', 'discovered',
  'clips-gemini-2026-10')$$, 'authenticated discovered-camera insert remains supported');
select is((select frame_egress_consent_version from cameras
  where id='b8400000-0000-4000-8000-000000000005'), null::text,
  'direct insert cannot pre-authorize clips');
select lives_ok($$select activate_camera_for_room('b8400000-0000-4000-8000-000000000001',
  'b8500000-0000-4000-8000-000000000001', 'Active', true)$$, 'legacy activation still works');
select is((select frame_egress_consent_version from cameras
  where id='b8400000-0000-4000-8000-000000000001'), null::text,
  'activation clears a formerly confirmed version');
select ok((select frame_egress_acknowledged_at = now() and
  frame_egress_acknowledged_by = current_setting('test.consent.owner')::uuid from cameras
  where id='b8400000-0000-4000-8000-000000000001'), 'activation retains legacy actor/time stamps');

select test_set_auth_uid(current_setting('test.consent.manager')::uuid);
select lives_ok($$select record_camera_clip_consent(
  'b8400000-0000-4000-8000-000000000002', 'clips-gemini-2026-10')$$,
  'manager can confirm a paused camera');
select is((select status::text from cameras
  where id='b8400000-0000-4000-8000-000000000002'), 'paused', 'confirmation never resumes monitoring');
select is((select frame_egress_acknowledged_by from cameras
  where id='b8400000-0000-4000-8000-000000000002'),
  current_setting('test.consent.manager')::uuid, 'manager is the recorded actor');
select lives_ok($$select record_camera_clip_consent(
  'b8400000-0000-4000-8000-000000000002', 'clips-gemini-2026-11')$$,
  'later notice can be recorded without discarding the prior audit');
reset role;
select is((select count(*) from audit_log where target_id='b8400000-0000-4000-8000-000000000002'
  and metadata->>'operation'='clip_consent'), 2::bigint, 'both notice confirmations remain in history');

select test_set_auth_uid(current_setting('test.consent.manager')::uuid);
select is(remove_camera_safely('b8400000-0000-4000-8000-000000000002')->>'disposition',
  'removed', 'camera with history is retained after removal');
select throws_ok($$select record_camera_clip_consent(
  'b8400000-0000-4000-8000-000000000002', 'clips-gemini-2026-11')$$, 'P0001',
  'conflict: finish camera setup first', 'removed paused camera cannot renew consent');
select ok((select frame_egress_acknowledged_at is null and frame_egress_acknowledged_by is null
  and frame_egress_consent_version = 'clips-gemini-2026-11' and status = 'paused'
  and device_info->>'removed_at' is not null from cameras
  where id='b8400000-0000-4000-8000-000000000002'),
  'refused confirmation leaves removed camera and invalidated acknowledgement unchanged');
select is((select count(*) from audit_log where target_id='b8400000-0000-4000-8000-000000000002'
  and metadata->>'operation'='clip_consent'), 2::bigint, 'refused confirmation adds no audit row');
select throws_ok($$select resume_camera_monitoring('b8400000-0000-4000-8000-000000000002')$$,
  'P0001', 'forbidden: hosted frame processing must be acknowledged before resume',
  'refused consent cannot reopen the removed camera through resume');

-- A stamp written before this fix must not qualify for the idempotent receipt.
reset role;
select set_config('request.jwt.claim.role', 'service_role', true);
update cameras set frame_egress_acknowledged_at = now() - interval '1 hour',
  frame_egress_acknowledged_by = current_setting('test.consent.manager')::uuid
  where id='b8400000-0000-4000-8000-000000000002';
select set_config('request.jwt.claim.role', 'authenticated', true);
select test_set_auth_uid(current_setting('test.consent.manager')::uuid);
select throws_ok($$select record_camera_clip_consent(
  'b8400000-0000-4000-8000-000000000002', 'clips-gemini-2026-11')$$, 'P0001',
  'conflict: finish camera setup first', 'removed camera cannot reuse a formerly recorded receipt');
select is((select frame_egress_acknowledged_at from cameras
  where id='b8400000-0000-4000-8000-000000000002'), now() - interval '1 hour',
  'refused receipt retry preserves prior audit timestamp');
select lives_ok($$select restore_camera('b8400000-0000-4000-8000-000000000002')$$,
  'removed camera can still return through the restore workflow');
select throws_ok($$select record_camera_clip_consent(
  'b8400000-0000-4000-8000-000000000002', 'clips-gemini-2026-11')$$, 'P0001',
  'conflict: finish camera setup first', 'restored camera still must finish setup before consent');

select test_set_auth_uid(current_setting('test.consent.staff')::uuid);
select throws_ok($$select record_camera_clip_consent(
  'b8400000-0000-4000-8000-000000000001', 'clips-gemini-2026-10')$$, 'P0001',
  'forbidden: admin access required to confirm camera clips', 'staff cannot confirm');
select test_set_auth_uid(current_setting('test.consent.other_owner')::uuid);
select throws_ok($$select record_camera_clip_consent(
  'b8400000-0000-4000-8000-000000000001', 'clips-gemini-2026-10')$$, 'P0001',
  'forbidden: camera not found in org', 'another tenant cannot confirm');
select set_config('request.jwt.claim.sub', gen_random_uuid()::text, true);
select throws_ok($$select record_camera_clip_consent(
  'b8400000-0000-4000-8000-000000000001', 'clips-gemini-2026-10')$$, 'P0001',
  'forbidden: admin access required to confirm camera clips', 'caller without organization cannot confirm');
select set_config('request.jwt.claim.sub', '', true);
select throws_ok($$select record_camera_clip_consent(
  'b8400000-0000-4000-8000-000000000001', 'clips-gemini-2026-10')$$, 'P0001',
  'forbidden: admin access required to confirm camera clips', 'missing authenticated user cannot confirm');

select * from finish();
rollback;
