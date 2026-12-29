\i supabase/tests/setup.sql
begin;
select plan(69);

-- Structural contracts -------------------------------------------------------
select has_function(
  'public',
  'activate_camera_for_room',
  array['uuid', 'uuid', 'text', 'boolean'],
  'atomic camera activation RPC exists'
);
select hasnt_function(
  'public',
  'activate_camera_for_room',
  array['uuid', 'uuid', 'text'],
  'activation cannot bypass hosted frame acknowledgement through an old overload'
);
select has_column(
  'public',
  'cameras',
  'frame_egress_acknowledged_at',
  'camera activation records when hosted frame processing was acknowledged'
);
select has_column(
  'public',
  'cameras',
  'frame_egress_acknowledged_by',
  'camera activation records who acknowledged hosted frame processing'
);
select has_function(
  'public',
  'match_inventory_item',
  array['uuid', 'uuid', 'text'],
  'catalog matching requires an organization and source room'
);
select function_privs_are(
  'public',
  'activate_camera_for_room',
  array['uuid', 'uuid', 'text', 'boolean'],
  'anon',
  array[]::name[],
  'anon cannot activate cameras'
);
select function_privs_are(
  'public',
  'activate_camera_for_room',
  array['uuid', 'uuid', 'text', 'boolean'],
  'authenticated',
  array['EXECUTE'],
  'authenticated managers can call the guarded activation RPC'
);
select function_privs_are(
  'public',
  'match_inventory_item',
  array['uuid', 'uuid', 'text'],
  'authenticated',
  array[]::name[],
  'authenticated clients cannot call the privileged matcher directly'
);
select function_privs_are(
  'public',
  'match_inventory_item',
  array['uuid', 'uuid', 'text'],
  'service_role',
  array['EXECUTE'],
  'only the trusted service path can call the room-aware matcher'
);
select ok(
  not exists (
    select 1
      from pg_policies
     where schemaname = 'public'
       and tablename = 'inference_results'
       and cmd = 'UPDATE'
  )
  and not exists (
    select 1
      from pg_policies
     where schemaname = 'public'
       and tablename = 'rooms'
       and cmd = 'DELETE'
  )
  and not exists (
    select 1
      from pg_policies
     where schemaname = 'public'
       and tablename = 'cameras'
       and cmd = 'DELETE'
  )
  and not exists (
    select 1
      from pg_policies
     where schemaname = 'public'
       and tablename = 'agents'
       and cmd = 'UPDATE'
  ),
  'sensitive review, room, camera, and agent writes are RPC or service-only'
);
select ok(
  pg_get_functiondef('public.guard_camera_activation()'::regprocedure)
    ~* 'new[.]frame_egress_acknowledged_at[[:space:]]*:=[[:space:]]*now[(][)]',
  'the database, not the client, sets an active camera acknowledgement timestamp'
);
select ok(
  not exists (
    select 1
      from pg_proc p
      cross join lateral aclexplode(
        coalesce(p.proacl, acldefault('f', p.proowner))
      ) privilege
     where p.oid = 'public.apply_inference_result(uuid)'::regprocedure
       and privilege.grantee = 0
       and privilege.privilege_type = 'EXECUTE'
  )
    and not has_function_privilege('anon', 'public.apply_inference_result(uuid)', 'EXECUTE')
    and not has_function_privilege('authenticated', 'public.apply_inference_result(uuid)', 'EXECUTE')
    and has_function_privilege('service_role', 'public.apply_inference_result(uuid)', 'EXECUTE'),
  'the automatic inference gate is service-only'
);
select hasnt_function(
  'public',
  'approve_inference_result',
  array['uuid'],
  'the whole-result approval shortcut was dropped (20261024061000); review names its items'
);
select ok(
  not exists (
    select 1
      from pg_proc p
      cross join lateral aclexplode(
        coalesce(p.proacl, acldefault('f', p.proowner))
      ) privilege
     where p.oid = 'public.approve_inference_result_items(uuid,jsonb)'::regprocedure
       and privilege.grantee = 0
       and privilege.privilege_type = 'EXECUTE'
  )
    and not has_function_privilege(
      'anon',
      'public.approve_inference_result_items(uuid,jsonb)',
      'EXECUTE'
    )
    and has_function_privilege(
      'authenticated',
      'public.approve_inference_result_items(uuid,jsonb)',
      'EXECUTE'
    ),
  'manual edited-result approval is authenticated but never public or anon'
);
select has_column(
  'public',
  'cameras',
  'room_id',
  'one camera can belong to at most one room'
);
select col_has_check(
  'public',
  'agents',
  'status',
  'agent lifecycle status is constrained'
);
select lives_ok(
  $$insert into public.agents (token_hash, status)
    values ('camera-room-expired-agent', 'expired')$$,
  'expired is an allowed terminal pairing status'
);
select ok(
  pg_get_functiondef('camera_attribution.legacy_apply(uuid)'::regprocedure)
    ~* 'from[[:space:]]+public[.]rooms(.|[[:space:]])*for[[:space:]]+update'
    and pg_get_functiondef('camera_attribution.legacy_apply(uuid)'::regprocedure)
    ~* 'from[[:space:]]+public[.]inventory_items(.|[[:space:]])*for[[:space:]]+update'
    and pg_get_functiondef('camera_attribution.legacy_approve(uuid)'::regprocedure)
    ~* 'from[[:space:]]+public[.]rooms(.|[[:space:]])*for[[:space:]]+update'
    and pg_get_functiondef('camera_attribution.legacy_approve(uuid)'::regprocedure)
    ~* 'from[[:space:]]+public[.]inventory_items(.|[[:space:]])*for[[:space:]]+update'
    and pg_get_functiondef(
      'camera_attribution.legacy_approve_items(uuid,jsonb)'::regprocedure
    ) ~* 'from[[:space:]]+public[.]rooms(.|[[:space:]])*for[[:space:]]+update'
    and pg_get_functiondef(
      'camera_attribution.legacy_approve_items(uuid,jsonb)'::regprocedure
    ) ~* 'from[[:space:]]+public[.]inventory_items(.|[[:space:]])*for[[:space:]]+update',
  'inference writers lock authoritative rooms and inventory rows before writes'
);
select ok(
  pg_get_functiondef(
    'public.activate_camera_for_room(uuid,uuid,text,boolean)'::regprocedure
  )
    ~* 'from[[:space:]]+public[.]agents(.|[[:space:]])*for[[:space:]]+update',
  'activation locks the paired agent through the camera state change'
);

-- Multi-tenant camera, room, and inventory fixtures -------------------------
do $$
declare
  v_org_a uuid;
  v_owner_a uuid;
  v_manager_a uuid := gen_random_uuid();
  v_staff_a uuid := gen_random_uuid();
  v_org_b uuid;
  v_owner_b uuid;
  v_building_a uuid := gen_random_uuid();
  v_building_b uuid := gen_random_uuid();
  v_room_a uuid := gen_random_uuid();
  v_room_sibling uuid := gen_random_uuid();
  v_room_unassigned uuid := gen_random_uuid();
  v_room_receiving uuid := gen_random_uuid();
  v_room_b uuid := gen_random_uuid();
  v_agent_a uuid := gen_random_uuid();
  v_agent_a_other uuid := gen_random_uuid();
  v_agent_b uuid := gen_random_uuid();
  v_camera_a uuid := gen_random_uuid();
  v_camera_owner uuid := gen_random_uuid();
  v_camera_staff uuid := gen_random_uuid();
  v_camera_atomic uuid := gen_random_uuid();
  v_camera_bad_agent uuid := gen_random_uuid();
  v_camera_reserved uuid := gen_random_uuid();
  v_camera_missing_room uuid := gen_random_uuid();
  v_camera_webcam uuid := gen_random_uuid();
  v_catalog uuid := gen_random_uuid();
  v_item_a uuid := gen_random_uuid();
  v_item_sibling uuid := gen_random_uuid();
  v_item_removed uuid := gen_random_uuid();
begin
  set local role postgres;
  -- Fixture setup deliberately includes legacy-invalid active cameras. Mark
  -- this privileged seed as service work so the authenticated-user trigger is
  -- still exercised only by the assertions below.
  perform set_config('request.jwt.claim.role', 'service_role', true);
  select org_id, user_id into v_org_a, v_owner_a from test_make_camera_org('camera_room_a');
  select org_id, user_id into v_org_b, v_owner_b from test_make_camera_org('camera_room_b');

  insert into auth.users
    (id, email, created_at, updated_at, raw_app_meta_data, raw_user_meta_data,
     is_super_admin, encrypted_password)
  values
    (v_manager_a, 'camera_manager@example.test', now(), now(), '{}'::jsonb,
     '{}'::jsonb, false, ''),
    (v_staff_a, 'camera_staff@example.test', now(), now(), '{}'::jsonb,
     '{}'::jsonb, false, '');
  insert into public.users (id, organization_id, email, name, role)
  values
    (v_manager_a, v_org_a, 'camera_manager@example.test', 'Manager', 'manager'),
    (v_staff_a, v_org_a, 'camera_staff@example.test', 'Staff', 'staff');

  insert into public.locations (id, organization_id, name)
  values
    (v_building_a, v_org_a, 'Building A'),
    (v_building_b, v_org_b, 'Building B');
  insert into public.rooms (id, organization_id, location_id, name)
  values
    (v_room_a, v_org_a, v_building_a, 'Pantry'),
    (v_room_sibling, v_org_a, v_building_a, 'Supply Closet'),
    (v_room_unassigned, v_org_a, v_building_a, 'Unassigned'),
    (v_room_receiving, v_org_a, v_building_a, 'Receiving'),
    (v_room_b, v_org_b, v_building_b, 'Other Org Room');

  insert into public.agents
    (id, organization_id, name, token_hash, status)
  values
    (v_agent_a, v_org_a, 'Helper A', 'camera-room-helper-a', 'offline'),
    (v_agent_a_other, v_org_a, 'Helper A2', 'camera-room-helper-a2', 'offline'),
    (v_agent_b, v_org_b, 'Helper B', 'camera-room-helper-b', 'offline');

  insert into public.cameras
    (id, organization_id, label, connection_type, status, agent_ref,
     needs_credentials)
  values
    (v_camera_a, v_org_a, 'Discovered A', 'rtsp', 'discovered', v_agent_a, false),
    (v_camera_owner, v_org_a, 'Discovered owner', 'rtsp', 'discovered', v_agent_a, false),
    (v_camera_staff, v_org_a, 'Discovered staff', 'rtsp', 'discovered', v_agent_a, false),
    (v_camera_atomic, v_org_a, 'Atomic original', 'rtsp', 'discovered', v_agent_a, false),
    (v_camera_bad_agent, v_org_a, 'Wrong helper org', 'rtsp', 'discovered', v_agent_b, false),
    (v_camera_reserved, v_org_a, 'Reserved source', 'rtsp', 'active', v_agent_a, false),
    (v_camera_missing_room, v_org_a, 'Missing source', 'rtsp', 'active', v_agent_a, false);
  insert into public.cameras
    (id, organization_id, label, connection_type, status,
     frame_egress_acknowledged_at, frame_egress_acknowledged_by)
  values
    (v_camera_webcam, v_org_a, 'Browser webcam', 'webcam', 'paused', now(), v_manager_a);

  -- Deliberately seed one legacy-invalid reserved assignment as postgres. The
  -- inference gate must independently reject it even if old data bypassed setup.

  insert into public.canonical_items
    (id, canonical_name, alt_names, vertical, category)
  values
    (v_catalog, 'Paper Towels', array['Towels'], 'other', 'supplies');
  insert into public.inventory_items
    (id, organization_id, canonical_item_id, display_name, room_id,
     quantity_on_hand, removed_at)
  values
    (v_item_a, v_org_a, v_catalog, 'Paper Towels', v_room_a, 10, null),
    (v_item_sibling, v_org_a, v_catalog, 'Paper Towels', v_room_sibling, 20, null),
    (v_item_removed, v_org_a, v_catalog, 'Paper Towels', v_room_a, 99, now());

  -- This file tests ROOM safety — which room a delta may touch and under whose
  -- authority — which is orthogonal to whether the organization opted into
  -- automatic writes at all. That second question is `vision.auto_apply_enabled`
  -- (20260811174059), off by default and covered by its own file. Opt this
  -- fixture org in so the assertions below still reach the automatic branch
  -- instead of all collapsing into needs_review for the same unrelated reason.
  insert into public.org_settings (organization_id, key, value)
  values (v_org_a, 'vision.auto_apply_enabled', 'true'::jsonb)
  on conflict (organization_id, key) do update set value = excluded.value;

  perform set_config('test.camera.org_a', v_org_a::text, true);
  perform set_config('test.camera.owner_a', v_owner_a::text, true);
  perform set_config('test.camera.manager_a', v_manager_a::text, true);
  perform set_config('test.camera.staff_a', v_staff_a::text, true);
  perform set_config('test.camera.org_b', v_org_b::text, true);
  perform set_config('test.camera.owner_b', v_owner_b::text, true);
  perform set_config('test.camera.room_a', v_room_a::text, true);
  perform set_config('test.camera.room_sibling', v_room_sibling::text, true);
  perform set_config('test.camera.room_unassigned', v_room_unassigned::text, true);
  perform set_config('test.camera.room_receiving', v_room_receiving::text, true);
  perform set_config('test.camera.room_b', v_room_b::text, true);
  perform set_config('test.camera.camera_a', v_camera_a::text, true);
  perform set_config('test.camera.camera_owner', v_camera_owner::text, true);
  perform set_config('test.camera.camera_staff', v_camera_staff::text, true);
  perform set_config('test.camera.camera_atomic', v_camera_atomic::text, true);
  perform set_config('test.camera.camera_bad_agent', v_camera_bad_agent::text, true);
  perform set_config('test.camera.camera_reserved', v_camera_reserved::text, true);
  perform set_config('test.camera.camera_missing_room', v_camera_missing_room::text, true);
  perform set_config('test.camera.camera_webcam', v_camera_webcam::text, true);
  perform set_config('test.camera.agent_a', v_agent_a::text, true);
  perform set_config('test.camera.agent_a_other', v_agent_a_other::text, true);
  perform set_config('test.camera.item_a', v_item_a::text, true);
  perform set_config('test.camera.item_sibling', v_item_sibling::text, true);
  perform set_config('test.camera.item_removed', v_item_removed::text, true);
  perform set_config('request.jwt.claim.role', 'authenticated', true);
end $$;

-- Activation is manager/owner-only, tenant-safe, atomic, and idempotent. -------
select test_set_auth_uid(current_setting('test.camera.manager_a')::uuid);
select throws_ok(
  format(
    $$insert into public.cameras (
      organization_id,
      label,
      connection_type,
      status
    ) values (%L::uuid, 'Bypass camera', 'webcam', 'active')$$,
    current_setting('test.camera.org_a')
  ),
  'P0001',
  null,
  'an authenticated insert cannot create an active camera without acknowledgement'
);
select throws_ok(
  format(
    'select public.resume_camera_monitoring(%L::uuid)',
    current_setting('test.camera.camera_owner')
  ),
  'P0001',
  'forbidden: hosted frame processing must be acknowledged before resume',
  'an unacknowledged camera cannot resume through the management RPC'
);
select throws_ok(
  format(
    'select public.activate_camera_for_room(%L::uuid, %L::uuid, %L, false)',
    current_setting('test.camera.camera_a'),
    current_setting('test.camera.room_a'),
    'Pantry Camera'
  ),
  'P0001',
  null,
  'activation rejects a caller that did not acknowledge hosted frame processing'
);
select lives_ok(
  format(
    'select public.activate_camera_for_room(%L::uuid, %L::uuid, %L, true)',
    current_setting('test.camera.camera_a'),
    current_setting('test.camera.room_a'),
    'Pantry Camera'
  ),
  'a manager can activate a discovered camera owned by a paired helper'
);
select results_eq(
  format(
    $$select c.status::text, c.label, c.id
        from public.cameras c
        join public.rooms r on r.id = %L::uuid and c.room_id=r.id
       where c.id = %L::uuid$$,
    current_setting('test.camera.room_a'),
    current_setting('test.camera.camera_a')
  ),
  format(
    $$values (
      'active'::text,
      'Pantry Camera'::text,
      %L::uuid
    )$$,
    current_setting('test.camera.camera_a')
  ),
  'activation changes camera state and room assignment together'
);
select results_eq(
  format(
    $$select frame_egress_acknowledged_at is not null,
             frame_egress_acknowledged_by
        from public.cameras
       where id = %L::uuid$$,
    current_setting('test.camera.camera_a')
  ),
  format(
    $$values (true, %L::uuid)$$,
    current_setting('test.camera.manager_a')
  ),
  'activation audits the administrator frame-egress acknowledgement'
);
select throws_ok(
  format(
    $$update public.cameras
         set frame_egress_acknowledged_by = gen_random_uuid()
       where id = %L::uuid$$,
    current_setting('test.camera.camera_a')
  ),
  'P0001',
  'forbidden: camera activation must use the camera setup workflow',
  'direct DML cannot forge the frame-egress acknowledgement audit'
);
update public.cameras
   set status = 'paused'
 where id = current_setting('test.camera.camera_a')::uuid;
select lives_ok(
  format(
    'select public.activate_camera_for_room(%L::uuid, %L::uuid, %L, true)',
    current_setting('test.camera.camera_a'),
    current_setting('test.camera.room_a'),
    'Pantry Camera'
  ),
  'a compensated paused camera can retry the acknowledged activation'
);
select is(
  (
    select count(*)::integer
    from public.cameras
    where id = current_setting('test.camera.camera_a')::uuid and room_id is not null
  ),
  1,
  'idempotent activation leaves exactly one room assignment'
);
select lives_ok(
  format(
    'select public.resume_camera_monitoring(%L::uuid)',
    current_setting('test.camera.camera_webcam')
  ),
  'an acknowledged browser webcam can resume without an on-site helper'
);
select is(
  (
    select status::text
      from public.cameras
     where id = current_setting('test.camera.camera_webcam')::uuid
  ),
  'active',
  'browser webcam resume restores active monitoring'
);
select results_eq(
  format(
    $$select agent_ref,
             agent_ref = %L::uuid,
             agent_ref <> %L::uuid
        from public.cameras
       where id = %L::uuid$$,
    current_setting('test.camera.agent_a'),
    current_setting('test.camera.agent_a_other'),
    current_setting('test.camera.camera_a')
  ),
  format(
    $$values (%L::uuid, true, true)$$,
    current_setting('test.camera.agent_a')
  ),
  'activation preserves the camera helper and cannot claim another same-org helper'
);

select test_set_auth_uid(current_setting('test.camera.owner_a')::uuid);
select lives_ok(
  format(
    'select public.activate_camera_for_room(%L::uuid, %L::uuid, %L, true)',
    current_setting('test.camera.camera_owner'),
    current_setting('test.camera.room_sibling'),
    'Owner Camera'
  ),
  'an owner can activate a discovered camera'
);

select test_set_auth_uid(current_setting('test.camera.staff_a')::uuid);
select throws_ok(
  format(
    'select public.activate_camera_for_room(%L::uuid, %L::uuid, %L, true)',
    current_setting('test.camera.camera_staff'),
    current_setting('test.camera.room_sibling'),
    'Staff Camera'
  ),
  'P0001',
  null,
  'staff cannot activate a camera'
);
select throws_ok(
  format(
    'select public.set_room_camera(%L::uuid, %L::uuid)',
    current_setting('test.camera.room_sibling'),
    current_setting('test.camera.camera_staff')
  ),
  'P0001',
  null,
  'staff cannot assign a camera through the legacy RPC'
);
do $$
declare
  v_pause_count integer;
  v_resume_count integer;
  v_remove_count integer;
begin
  update public.cameras
     set status = 'paused'
   where id = current_setting('test.camera.camera_staff')::uuid;
  get diagnostics v_pause_count = row_count;
  update public.cameras
     set status = 'active'
   where id = current_setting('test.camera.camera_staff')::uuid;
  get diagnostics v_resume_count = row_count;
  delete from public.cameras
   where id = current_setting('test.camera.camera_staff')::uuid;
  get diagnostics v_remove_count = row_count;
  perform set_config('test.camera.staff_camera_rows',
    concat_ws(',', v_pause_count, v_resume_count, v_remove_count), true);
end $$;
select is(
  current_setting('test.camera.staff_camera_rows'),
  '0,0,0',
  'staff cannot pause, resume, or remove cameras through RLS'
);

select test_set_auth_uid(current_setting('test.camera.owner_b')::uuid);
select throws_ok(
  format(
    'select public.activate_camera_for_room(%L::uuid, %L::uuid, %L, true)',
    current_setting('test.camera.camera_staff'),
    current_setting('test.camera.room_b'),
    'Cross Org Camera'
  ),
  'P0001',
  null,
  'another organization cannot activate a camera'
);

select test_set_auth_uid(current_setting('test.camera.manager_a')::uuid);
select throws_ok(
  format(
    'select public.activate_camera_for_room(%L::uuid, %L::uuid, %L, true)',
    current_setting('test.camera.camera_bad_agent'),
    current_setting('test.camera.room_sibling'),
    'Wrong Helper Camera'
  ),
  'P0001',
  null,
  'activation rejects a camera whose helper is paired to another organization'
);
select throws_ok(
  format(
    'select public.activate_camera_for_room(%L::uuid, %L::uuid, %L, true)',
    current_setting('test.camera.camera_staff'),
    current_setting('test.camera.room_unassigned'),
    'Reserved Camera'
  ),
  'P0001',
  null,
  'activation rejects the Unassigned room'
);
select throws_ok(
  format(
    'select public.activate_camera_for_room(%L::uuid, %L::uuid, %L, true)',
    current_setting('test.camera.camera_staff'),
    current_setting('test.camera.room_receiving'),
    'Receiving Camera'
  ),
  'P0001',
  null,
  'activation rejects the Receiving room'
);
select throws_ok(
  format(
    'select public.activate_camera_for_room(%L::uuid, %L::uuid, %L, true)',
    current_setting('test.camera.camera_staff'),
    current_setting('test.camera.room_b'),
    'Cross Org Room'
  ),
  'P0001',
  null,
  'activation rejects a room in another organization'
);
select throws_ok(
  format(
    'select public.activate_camera_for_room(%L::uuid, %L::uuid, %L, true)',
    current_setting('test.camera.camera_atomic'),
    gen_random_uuid(),
    'Atomic changed'
  ),
  'P0001',
  null,
  'a failed activation rolls back'
);
select results_eq(
  format(
    $$select status::text, label
        from public.cameras
       where id = %L::uuid$$,
    current_setting('test.camera.camera_atomic')
  ),
  $$values ('discovered'::text, 'Atomic original'::text)$$,
  'failed activation leaves the camera unchanged'
);
-- One network camera per room until cross-camera identity exists (PM-554).
select throws_ok(
  format(
    'select public.activate_camera_for_room(%L::uuid, %L::uuid, %L, true)',
    current_setting('test.camera.camera_staff'),
    current_setting('test.camera.room_sibling'),
    'Occupied Room Camera'
  ),
  'P0001',
  'conflict: Supply Closet already has a camera. Replace it or choose another room.',
  'an additional camera cannot join an occupied room'
);
select throws_ok(
  format(
    'select public.set_room_camera(%L::uuid, %L::uuid)',
    current_setting('test.camera.room_sibling'),
    current_setting('test.camera.camera_staff')
  ),
  'P0001',
  'conflict: Supply Closet already has a camera. Replace it or choose another room.',
  'the assignment RPC refuses it the same way'
);
select results_eq(
  format(
    $$select c.status::text, c.room_id
        from public.cameras c
       where c.id = %L::uuid$$,
    current_setting('test.camera.camera_staff')
  ),
  $$values ('discovered'::text, null::uuid)$$,
  'the refused camera is left unassigned'
);
select throws_ok(
  format(
    'update public.cameras set room_id = %2$L::uuid where id = %1$L::uuid',
    current_setting('test.camera.camera_a'),
    current_setting('test.camera.room_sibling')
  ),
  'P0001',
  null,
  'a successful RPC does not leave a guard bypass for later direct DML'
);

-- Matching is constrained to the camera's source room. -----------------------
set local role postgres;
select set_config('request.jwt.claim.role', 'service_role', true);
select results_eq(
  format(
    $$select item_id
        from public.match_inventory_item(%L::uuid, %L::uuid, 'Paper Towels')$$,
    current_setting('test.camera.org_a'),
    current_setting('test.camera.room_a')
  ),
  format(
    'values (%L::uuid)',
    current_setting('test.camera.item_a')
  ),
  'room-aware matching returns the active item in the source room'
);
select is(
  (
    select count(*)::integer
    from public.match_inventory_item(
      current_setting('test.camera.org_a')::uuid,
      current_setting('test.camera.room_a')::uuid,
      'Paper Towels'
    )
    where item_id = current_setting('test.camera.item_sibling')::uuid
  ),
  0,
  'the same product in a sibling room is never a match candidate'
);
select results_eq(
  format(
    $$select item_id
        from public.match_inventory_item(%L::uuid, %L::uuid, 'Towels')$$,
    current_setting('test.camera.org_a'),
    current_setting('test.camera.room_a')
  ),
  format('values (%L::uuid)', current_setting('test.camera.item_a')),
  'canonical aliases resolve only to an active item in the source room'
);
select results_eq(
  format(
    $$select item_id
        from public.match_inventory_item(%L::uuid, %L::uuid, 'Paper Towel')$$,
    current_setting('test.camera.org_a'),
    current_setting('test.camera.room_a')
  ),
  format('values (%L::uuid)', current_setting('test.camera.item_a')),
  'fuzzy matching remains scoped to active source-room inventory'
);
select is(
  (
    select count(*)::integer
      from public.match_inventory_item(
        current_setting('test.camera.org_a')::uuid,
        current_setting('test.camera.room_a')::uuid,
        'Paper Towels'
      )
     where item_id = current_setting('test.camera.item_removed')::uuid
  ),
  0,
  'soft-deleted inventory is never returned by the matcher'
);

-- Automatic and manual writers independently revalidate the source room. -----
do $$
declare
  v_result_ok uuid := gen_random_uuid();
  v_result_sibling uuid := gen_random_uuid();
  v_result_missing uuid := gen_random_uuid();
  v_result_reserved uuid := gen_random_uuid();
  v_result_review uuid := gen_random_uuid();
  v_result_review_items uuid := gen_random_uuid();
  v_result_review_ok uuid := gen_random_uuid();
  v_result_review_items_ok uuid := gen_random_uuid();
  v_result_review_malformed uuid := gen_random_uuid();
  v_result_review_items_malformed uuid := gen_random_uuid();
begin
  set local role postgres;
  insert into public.inference_results
    (id, camera_id, organization_id, source_room_id, captured_at, deltas, status)
  values
    (
      v_result_ok,
      current_setting('test.camera.camera_a')::uuid,
      current_setting('test.camera.org_a')::uuid,
      current_setting('test.camera.room_a')::uuid,
      now(),
      jsonb_build_array(jsonb_build_object(
        'class_name', 'Paper Towels',
        'quantity', 2,
        'confidence', 0.99,
        'machine_corroborated', true,
        'event_evidence_verified', true,
        'quantity_basis', 'base_units'
      )),
      'pending'
    ),
    (
      v_result_sibling,
      current_setting('test.camera.camera_a')::uuid,
      current_setting('test.camera.org_a')::uuid,
      current_setting('test.camera.room_a')::uuid,
      now(),
      jsonb_build_array(jsonb_build_object(
        'inventory_item_id', current_setting('test.camera.item_sibling'),
        'quantity', 3,
        'user_confirmed', true
      )),
      'pending'
    ),
    (
      v_result_missing,
      current_setting('test.camera.camera_missing_room')::uuid,
      current_setting('test.camera.org_a')::uuid,
      null,
      now(),
      jsonb_build_array(jsonb_build_object(
        'inventory_item_id', current_setting('test.camera.item_a'),
        'quantity', 4,
        'user_confirmed', true
      )),
      'pending'
    ),
    (
      v_result_reserved,
      current_setting('test.camera.camera_reserved')::uuid,
      current_setting('test.camera.org_a')::uuid,
      current_setting('test.camera.room_unassigned')::uuid,
      now(),
      jsonb_build_array(jsonb_build_object(
        'inventory_item_id', current_setting('test.camera.item_a'),
        'quantity', 5,
        'user_confirmed', true
      )),
      'pending'
    ),
    (
      v_result_review,
      current_setting('test.camera.camera_a')::uuid,
      current_setting('test.camera.org_a')::uuid,
      current_setting('test.camera.room_a')::uuid,
      now(),
      '[]'::jsonb,
      'needs_review'
    ),
    (
      v_result_review_items,
      current_setting('test.camera.camera_a')::uuid,
      current_setting('test.camera.org_a')::uuid,
      current_setting('test.camera.room_a')::uuid,
      now(),
      '[]'::jsonb,
      'needs_review'
    ),
    (
      v_result_review_ok,
      current_setting('test.camera.camera_a')::uuid,
      current_setting('test.camera.org_a')::uuid,
      current_setting('test.camera.room_a')::uuid,
      now(),
      '[]'::jsonb,
      'needs_review'
    ),
    (
      v_result_review_items_ok,
      current_setting('test.camera.camera_a')::uuid,
      current_setting('test.camera.org_a')::uuid,
      current_setting('test.camera.room_a')::uuid,
      now(),
      '[]'::jsonb,
      'needs_review'
    ),
    (
      v_result_review_malformed,
      current_setting('test.camera.camera_a')::uuid,
      current_setting('test.camera.org_a')::uuid,
      current_setting('test.camera.room_a')::uuid,
      now(),
      '[]'::jsonb,
      'needs_review'
    ),
    (
      v_result_review_items_malformed,
      current_setting('test.camera.camera_a')::uuid,
      current_setting('test.camera.org_a')::uuid,
      current_setting('test.camera.room_a')::uuid,
      now(),
      '[]'::jsonb,
      'needs_review'
    );
  update public.inference_results
     set pending_deltas = jsonb_build_array(jsonb_build_object(
       'inventory_item_id', current_setting('test.camera.item_sibling'),
       'quantity', 6,
       'source_index', 0
     ))
   where id = v_result_review;
  update public.inference_results
     set pending_deltas = jsonb_build_array(jsonb_build_object(
       'inventory_item_id', current_setting('test.camera.item_a'),
       'quantity', 1,
       'source_index', 0
     ))
   where id = v_result_review_ok;
  update public.inference_results
     set pending_deltas = jsonb_build_array(jsonb_build_object(
       'inventory_item_id', 'not-a-uuid',
       'quantity', 1,
       'source_index', 0
     ))
   where id = v_result_review_malformed;
  update public.inference_results
     set pending_deltas = jsonb_build_array(jsonb_build_object(
       'inventory_item_id', current_setting('test.camera.item_sibling'),
       'quantity', 7,
       'source_index', 0
     ))
   where id = v_result_review_items;
  update public.inference_results
     set pending_deltas = jsonb_build_array(jsonb_build_object(
       'inventory_item_id', current_setting('test.camera.item_a'),
       'quantity', 2,
       'source_index', 0
     ))
   where id = v_result_review_items_ok;
  update public.inference_results
     set pending_deltas = jsonb_build_array(jsonb_build_object(
       'inventory_item_id', current_setting('test.camera.item_a'),
       'quantity', 1,
       'source_index', 0
     ))
   where id = v_result_review_items_malformed;

  perform set_config('test.camera.result_ok', v_result_ok::text, true);
  perform set_config('test.camera.result_sibling', v_result_sibling::text, true);
  perform set_config('test.camera.result_missing', v_result_missing::text, true);
  perform set_config('test.camera.result_reserved', v_result_reserved::text, true);
  perform set_config('test.camera.result_review', v_result_review::text, true);
  perform set_config('test.camera.result_review_items', v_result_review_items::text, true);
  perform set_config('test.camera.result_review_ok', v_result_review_ok::text, true);
  perform set_config(
    'test.camera.result_review_items_ok',
    v_result_review_items_ok::text,
    true
  );
  perform set_config(
    'test.camera.result_review_malformed',
    v_result_review_malformed::text,
    true
  );
  perform set_config(
    'test.camera.result_review_items_malformed',
    v_result_review_items_malformed::text,
    true
  );
end $$;

set local role service_role;
select public.apply_inference_result(current_setting('test.camera.result_ok')::uuid);
select public.apply_inference_result(current_setting('test.camera.result_ok')::uuid);
select public.apply_inference_result(current_setting('test.camera.result_sibling')::uuid);
select public.apply_inference_result(current_setting('test.camera.result_missing')::uuid);
select public.apply_inference_result(current_setting('test.camera.result_reserved')::uuid);
set local role postgres;

select results_eq(
  format(
    $$select quantity_on_hand,
             (select count(*)::integer
                from public.inventory_changes
               where inference_result_id = %L::uuid)
        from public.inventory_items
       where id = %L::uuid$$,
    current_setting('test.camera.result_ok'),
    current_setting('test.camera.item_a')
  ),
  $$values (12, 1)$$,
  'repeated automatic gate calls apply one same-room change exactly once'
);
select is(
  (
    select quantity_on_hand
    from public.inventory_items
    where id = current_setting('test.camera.item_sibling')::uuid
  ),
  20,
  'an explicit sibling-room item is rejected by the automatic gate'
);
select results_eq(
  format(
    $$select status
        from public.inference_results
       where id in (%L::uuid, %L::uuid, %L::uuid)
       order by id$$,
    current_setting('test.camera.result_sibling'),
    current_setting('test.camera.result_missing'),
    current_setting('test.camera.result_reserved')
  ),
  format(
    $$select status
        from (values
          (%L::uuid, 'needs_review'::text),
          (%L::uuid, 'needs_review'::text),
          (%L::uuid, 'needs_review'::text)
        ) expected(id, status)
       order by id$$,
    current_setting('test.camera.result_sibling'),
    current_setting('test.camera.result_missing'),
    current_setting('test.camera.result_reserved')
  ),
  'sibling-item, missing-room, and reserved-room results cannot auto-apply'
);
select results_eq(
  format(
    $$select notes::jsonb ->> 'camera_id',
             notes::jsonb ->> 'room_id',
             notes::jsonb ->> 'inference_result_id'
        from public.inventory_changes
       where inference_result_id = %L::uuid$$,
    current_setting('test.camera.result_ok')
  ),
  format(
    $$values (%L::text, %L::text, %L::text)$$,
    current_setting('test.camera.camera_a'),
    current_setting('test.camera.room_a'),
    current_setting('test.camera.result_ok')
  ),
  'inventory-change metadata records source camera, room, and inference result'
);

select test_set_auth_uid(current_setting('test.camera.manager_a')::uuid);
-- The whole-result approval was dropped (20261024061000). These cases confirm
-- each reading exactly as the camera proposed it (its pending_deltas), which
-- is what approving it whole used to apply.
select throws_ok(
  format(
    $$select public.approve_inference_result_items(
      %L::uuid,
      jsonb_build_array(jsonb_build_object(
        'source_index', 0,
        'inventory_item_id', %L,
        'quantity', 6
      ))
    )$$,
    current_setting('test.camera.result_review'),
    current_setting('test.camera.item_sibling')
  ),
  'P0001',
  null,
  'confirming a reading as proposed rejects an explicit sibling-room item'
);
select throws_ok(
  format(
    $$select public.approve_inference_result_items(
      %L::uuid,
      jsonb_build_array(jsonb_build_object(
        'source_index', 0,
        'inventory_item_id', %L,
        'quantity', 7
      ))
    )$$,
    current_setting('test.camera.result_review_items'),
    current_setting('test.camera.item_sibling')
  ),
  'P0001',
  null,
  'edited-result approval rejects an explicit sibling-room item'
);
select is(
  (
    select quantity_on_hand
    from public.inventory_items
    where id = current_setting('test.camera.item_sibling')::uuid
  ),
  20,
  'failed review calls never change sibling-room inventory'
);

select lives_ok(
  format(
    $$select public.approve_inference_result_items(
      %L::uuid,
      jsonb_build_array(jsonb_build_object(
        'source_index', 0,
        'inventory_item_id', %L,
        'quantity', 1
      ))
    )$$,
    current_setting('test.camera.result_review_ok'),
    current_setting('test.camera.item_a')
  ),
  'confirming a reading as proposed applies valid source-room inventory'
);
select throws_ok(
  format(
    $$select public.approve_inference_result_items(
      %L::uuid,
      jsonb_build_array(jsonb_build_object(
        'source_index', 0,
        'inventory_item_id', %L,
        'quantity', 1
      ))
    )$$,
    current_setting('test.camera.result_review_ok'),
    current_setting('test.camera.item_a')
  ),
  'P0001',
  null,
  'repeating a completed as-proposed approval is a conflict'
);
select throws_ok(
  format(
    'select public.approve_inference_result_items(%L::uuid, null::jsonb)',
    current_setting('test.camera.result_review_items_ok')
  ),
  'P0001',
  null,
  'a null edited approval cannot silently approve zero changes'
);
select throws_ok(
  format(
    $$select public.approve_inference_result_items(
      %L::uuid,
      jsonb_build_array(jsonb_build_object(
        'source_index', 0,
        'inventory_item_id', %L,
        'quantity', 1000001
      ))
    )$$,
    current_setting('test.camera.result_review_items_ok'),
    current_setting('test.camera.item_a')
  ),
  'P0001',
  null,
  'direct RPC callers cannot bypass the review quantity ceiling'
);
select lives_ok(
  format(
    $$select public.approve_inference_result_items(
      %L::uuid,
      jsonb_build_array(jsonb_build_object(
        'source_index', 0,
        'inventory_item_id', %L,
        'quantity', 2
      ))
    )$$,
    current_setting('test.camera.result_review_items_ok'),
    current_setting('test.camera.item_a')
  ),
  'edited-result approval applies valid source-room inventory'
);
select throws_ok(
  format(
    $$select public.approve_inference_result_items(
      %L::uuid,
      jsonb_build_array(jsonb_build_object(
        'source_index', 0,
        'inventory_item_id', %L,
        'quantity', 2
      ))
    )$$,
    current_setting('test.camera.result_review_items_ok'),
    current_setting('test.camera.item_a')
  ),
  'P0001',
  null,
  'repeating a completed edited-result approval is a conflict'
);
select results_eq(
  format(
    $$select quantity_on_hand,
             (select count(*)::integer
                from public.inventory_changes
               where inference_result_id in (%L::uuid, %L::uuid))
        from public.inventory_items
       where id = %L::uuid$$,
    current_setting('test.camera.result_review_ok'),
    current_setting('test.camera.result_review_items_ok'),
    current_setting('test.camera.item_a')
  ),
  $$values (15, 2)$$,
  'successful manual approvals apply exactly one change apiece'
);
select results_eq(
  format(
    $$select notes::jsonb ->> 'camera_id',
             notes::jsonb ->> 'room_id',
             notes::jsonb ->> 'inference_result_id'
        from public.inventory_changes
       where inference_result_id in (%L::uuid, %L::uuid)
       order by inference_result_id$$,
    current_setting('test.camera.result_review_ok'),
    current_setting('test.camera.result_review_items_ok')
  ),
  format(
    $$select camera_id, room_id, result_id
        from (values
          (%L::uuid, %L::text, %L::text, %L::text),
          (%L::uuid, %L::text, %L::text, %L::text)
        ) expected(sort_id, camera_id, room_id, result_id)
       order by sort_id$$,
    current_setting('test.camera.result_review_ok'),
    current_setting('test.camera.camera_a'),
    current_setting('test.camera.room_a'),
    current_setting('test.camera.result_review_ok'),
    current_setting('test.camera.result_review_items_ok'),
    current_setting('test.camera.camera_a'),
    current_setting('test.camera.room_a'),
    current_setting('test.camera.result_review_items_ok')
  ),
  'manual inventory changes retain camera, room, and result metadata'
);
-- A well-formed answer cannot approve over a malformed stored detection.
select throws_ok(
  format(
    $$select public.approve_inference_result_items(
      %L::uuid,
      jsonb_build_array(jsonb_build_object(
        'source_index', 0,
        'inventory_item_id', %L,
        'quantity', 1
      ))
    )$$,
    current_setting('test.camera.result_review_malformed'),
    current_setting('test.camera.item_a')
  ),
  'P0001',
  'invalid: pending detection is malformed',
  'approval rejects a malformed stored detection instead of discarding it'
);
select throws_ok(
  format(
    $$select public.approve_inference_result_items(
      %L::uuid,
      jsonb_build_array(jsonb_build_object(
        'source_index', 0,
        'inventory_item_id', %L,
        'quantity', 'many'
      ))
    )$$,
    current_setting('test.camera.result_review_items_malformed'),
    current_setting('test.camera.item_a')
  ),
  'P0001',
  null,
  'edited-result approval rejects malformed entries instead of discarding them'
);
select results_eq(
  format(
    $$select status
        from public.inference_results
       where id in (%L::uuid, %L::uuid)
       order by id$$,
    current_setting('test.camera.result_review_malformed'),
    current_setting('test.camera.result_review_items_malformed')
  ),
  format(
    $$select status
        from (values
          (%L::uuid, 'needs_review'::text),
          (%L::uuid, 'needs_review'::text)
        ) expected(id, status)
       order by id$$,
    current_setting('test.camera.result_review_malformed'),
    current_setting('test.camera.result_review_items_malformed')
  ),
  'malformed manual approvals remain visible in the review queue'
);

select * from finish();
rollback;
