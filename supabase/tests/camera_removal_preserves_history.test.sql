\i supabase/tests/setup.sql
begin;
select no_plan();

do $$
declare v_org uuid; v_owner uuid; v_other_org uuid; v_other_owner uuid; v_building uuid; v_other_building uuid;
begin
  perform set_config('request.jwt.claim.role', 'service_role', true);
  select org_id, user_id into v_org, v_owner from test_make_camera_org('CameraRemoval');
  select org_id, user_id into v_other_org, v_other_owner from test_make_camera_org('CameraRemovalOther');
  perform set_config('test.removal.org', v_org::text, true);
  perform set_config('test.removal.owner', v_owner::text, true);
  perform set_config('test.removal.other_owner', v_other_owner::text, true);
  insert into auth.users(id, email) values
    ('d5130000-0000-4000-8000-000000000001', 'removal-staff@example.test'),
    ('d5130000-0000-4000-8000-000000000002', 'removal-manager@example.test'),
    ('d5130000-0000-4000-8000-000000000003', 'removal-removed@example.test');
  insert into public.users(id, organization_id, email, role, removed_at) values
    ('d5130000-0000-4000-8000-000000000001', v_org, 'removal-staff@example.test', 'staff', null),
    ('d5130000-0000-4000-8000-000000000002', v_org, 'removal-manager@example.test', 'manager', null),
    ('d5130000-0000-4000-8000-000000000003', v_org, 'removal-removed@example.test', 'owner', now());
  insert into public.locations(organization_id, name) values(v_org, 'Building') returning id into v_building;
  insert into public.locations(organization_id, name) values(v_other_org, 'Other building') returning id into v_other_building;
  insert into public.rooms(id, organization_id, location_id, name) values
    ('d5131000-0000-4000-8000-000000000001', v_org, v_building, 'Pantry'),
    ('d5131000-0000-4000-8000-000000000002', v_org, v_building, 'New room'),
    ('d5131000-0000-4000-8000-000000000003', v_org, v_building, 'Inference room'),
    ('d5131000-0000-4000-8000-000000000004', v_other_org, v_other_building, 'Other room');
  insert into public.agents(id, organization_id, token_hash, status) values
    ('d5132000-0000-4000-8000-000000000001', v_org, 'removal-agent', 'online');
  insert into public.cameras(id, organization_id, label, status, connection_type, agent_ref,
    room_id, last_seen_at, frame_egress_acknowledged_at, frame_egress_acknowledged_by, device_info)
    select id, v_org, 'Legacy label', 'active', 'rtsp', 'd5132000-0000-4000-8000-000000000001',
      case when id in ('d5133000-0000-4000-8000-000000000001', 'd5133000-0000-4000-8000-000000000003')
        then 'd5131000-0000-4000-8000-000000000001'::uuid else 'd5131000-0000-4000-8000-000000000003'::uuid end,
      now(), now(), v_owner, jsonb_build_object('agent_identity', 'mac:' || id::text)
    from unnest(array[
      'd5133000-0000-4000-8000-000000000001'::uuid, 'd5133000-0000-4000-8000-000000000002',
      'd5133000-0000-4000-8000-000000000003', 'd5133000-0000-4000-8000-000000000006'
    ]) id;
  insert into public.cameras(id, organization_id, label, status, connection_type, device_info) values
    ('d5133000-0000-4000-8000-000000000007', v_other_org, 'Foreign camera', 'discovered', 'rtsp', null),
    ('d5133000-0000-4000-8000-000000000008', v_org, 'Dismissed discovery', 'discovered', 'rtsp',
      '{"agent_identity":"mac:dismissed","setup_dismissed_at":"2026-09-01T12:00:00Z"}');
  insert into public.inventory_items(id, organization_id, room_id, display_name, quantity_on_hand) values
    ('d5134000-0000-4000-8000-000000000001', v_org, 'd5131000-0000-4000-8000-000000000001', 'Gloves', 10),
    ('d5134000-0000-4000-8000-000000000002', v_org, 'd5131000-0000-4000-8000-000000000002', 'Gloves', 20),
    ('d5134000-0000-4000-8000-000000000003', v_org, 'd5131000-0000-4000-8000-000000000003', 'Rice', 30);
  insert into public.camera_events(id, organization_id, camera_id, status, triggered_at, snapshot_url, detections) values
    ('d5135000-0000-4000-8000-000000000001', v_org, 'd5133000-0000-4000-8000-000000000001', 'needs_review', now(),
      'https://example.test/evidence.jpg', '[{"inventory_item_id":"d5134000-0000-4000-8000-000000000001","quantity":-1,"confidence":0.9}]');
  insert into public.camera_events(id, organization_id, camera_id, status, triggered_at, created_at) values
    ('d5135000-0000-4000-8000-000000000002', v_org, 'd5133000-0000-4000-8000-000000000001', 'needs_review',
      now() - interval '30 minutes', now() - interval '30 minutes');
  insert into public.inference_results(id, organization_id, camera_id, source_room_id, captured_at, status, pending_deltas) values
    ('d5136000-0000-4000-8000-000000000001', v_org, 'd5133000-0000-4000-8000-000000000002',
      'd5131000-0000-4000-8000-000000000003', now(), 'needs_review',
      '[{"source_index":0,"inventory_item_id":"d5134000-0000-4000-8000-000000000003","quantity":-2,"confidence":0.9}]');
  insert into public.camera_stock_reviews(id, organization_id, room_id, camera_id, agent_ref,
    inventory_revision, monitoring_revision, created_by, receipt) values
    ('d5138000-0000-4000-8000-000000000001', v_org, 'd5131000-0000-4000-8000-000000000003',
      'd5133000-0000-4000-8000-000000000006', 'd5132000-0000-4000-8000-000000000001', 1, 'reviewed-start', v_owner, '{"replayed":false}');
end $$;

select function_privs_are('public', 'remove_camera_safely', array['uuid'], 'anon', array[]::name[],
  'Anonymous callers cannot remove cameras');
select function_privs_are('public', 'restore_camera', array['uuid'], 'anon', array[]::name[],
  'Anonymous callers cannot restore cameras');
select set_config('request.jwt.claim.role', 'authenticated', true);
select test_set_auth_uid('d5130000-0000-4000-8000-000000000001');
select throws_ok($$select public.remove_camera_safely('d5133000-0000-4000-8000-000000000001')$$,
  'P0001', 'forbidden: admin access required to remove cameras', 'Staff cannot remove cameras');
select throws_ok($$select public.restore_camera('d5133000-0000-4000-8000-000000000008')$$,
  'P0001', 'forbidden: admin access required to restore cameras', 'Staff cannot restore cameras');
select test_set_auth_uid('d5130000-0000-4000-8000-000000000003');
select throws_ok($$select public.remove_camera_safely('d5133000-0000-4000-8000-000000000001')$$,
  'P0001', 'forbidden: admin access required to remove cameras', 'Removed owners cannot remove cameras');
select test_set_auth_uid(current_setting('test.removal.owner')::uuid);
select throws_ok($$select public.remove_camera_safely('d5133000-0000-4000-8000-000000000007')$$,
  'P0001', 'not found: camera', 'Cross-tenant camera removal is refused');
select throws_ok($$select public.restore_camera('d5133000-0000-4000-8000-000000000007')$$,
  'P0001', 'not found: camera', 'Cross-tenant camera restoration is refused');
select throws_ok($$select public.remove_camera_safely('d5133000-0000-4000-8000-000000000099')$$,
  'P0001', 'not found: camera', 'A missing camera uses the same safe response');

select is(public.remove_camera_safely('d5133000-0000-4000-8000-000000000003'), '{"disposition":"deleted"}'::jsonb,
  'A never-used camera is physically deleted');
select is((select count(*)::integer from public.cameras where id = 'd5133000-0000-4000-8000-000000000003'),
  0, 'An unused camera no longer occupies a room or paid camera slot');
select is(public.remove_camera_safely('d5133000-0000-4000-8000-000000000001'), '{"disposition":"removed"}'::jsonb,
  'A webcam camera with pending history is removed without blocking on review');
select ok((select status = 'paused' and room_id is null and last_seen_at is null
  and frame_egress_acknowledged_at is null and frame_egress_acknowledged_by is null
  from public.cameras where id = 'd5133000-0000-4000-8000-000000000001'),
  'Removal stops monitoring, frees the room, and invalidates the previous activation proof');
select ok((select device_info @> '{"agent_identity":"mac:d5133000-0000-4000-8000-000000000001","removed_room_id":"d5131000-0000-4000-8000-000000000001","removed_room_name":"Pantry"}'::jsonb
  and device_info->>'removed_at' is not null and device_info->>'setup_dismissed_at' is not null
  from public.cameras where id = 'd5133000-0000-4000-8000-000000000001'),
  'Removal retains device identity and former-room context in the dismissal metadata');
select is((select snapshot_url from public.camera_events where id = 'd5135000-0000-4000-8000-000000000001'),
  'https://example.test/evidence.jpg', 'Pending review still has its evidence snapshot');
select is((select count(*)::integer from public.camera_events where camera_id = 'd5133000-0000-4000-8000-000000000001'),
  2, 'Removal retains every event, including an unfinished reservation');
select set_config('test.removal.info', (select device_info::text from public.cameras
  where id = 'd5133000-0000-4000-8000-000000000001'), true);
select is(public.remove_camera_safely('d5133000-0000-4000-8000-000000000001'), '{"disposition":"removed"}'::jsonb,
  'Retrying removal is safe');
select is((select device_info from public.cameras where id = 'd5133000-0000-4000-8000-000000000001'),
  current_setting('test.removal.info')::jsonb, 'A retry preserves the original removal timestamp and room');
select throws_ok($$select public.set_room_camera('d5131000-0000-4000-8000-000000000002','d5133000-0000-4000-8000-000000000001')$$,
  'P0001', 'conflict: restore this camera before assigning it to a room', 'Removed cameras require an explicit restore');
select throws_ok($$select public.delete_room('d5131000-0000-4000-8000-000000000001')$$,
  'P0001', 'conflict: review or finish this room''s camera detections before deleting it',
  'The former room cannot move its inventory while detached webcam reviews remain');

-- A discovery update based on stale device_info must lose its compare-and-set.
reset role;
select set_config('request.jwt.claim.role', 'service_role', true);
with stale_discovery as (
  update public.cameras set device_info = '{"agent_identity":"mac:stale"}'
    where id = 'd5133000-0000-4000-8000-000000000001'
      and device_info = '{"agent_identity":"mac:d5133000-0000-4000-8000-000000000001"}'::jsonb returning id
)
select is((select count(*)::integer from stale_discovery), 0, 'A stale discovery sweep cannot erase the removal marker');
update public.cameras set device_info = device_info || '{"model":"Rediscovered model"}'::jsonb
  where id = 'd5133000-0000-4000-8000-000000000001';
select ok((select status = 'paused' and device_info->>'setup_dismissed_at' is not null
  from public.cameras where id = 'd5133000-0000-4000-8000-000000000001'),
  'Rebased discovery metadata leaves the camera hidden and stopped');
select set_config('request.jwt.claim.role', 'authenticated', true);
select test_set_auth_uid('d5130000-0000-4000-8000-000000000002');
select lives_ok($$select public.restore_camera('d5133000-0000-4000-8000-000000000001')$$,
  'A manager can restore the retained camera');
select ok((select status = 'discovered' and room_id is null and last_seen_at is null
  and device_info->>'setup_dismissed_at' is null and device_info->>'removed_at' is null
  and device_info->>'removed_room_id' = 'd5131000-0000-4000-8000-000000000001'
  and device_info->>'model' = 'Rediscovered model'
  from public.cameras where id = 'd5133000-0000-4000-8000-000000000001'),
  'Restore returns to setup and preserves discovery changes and unresolved review context');
select throws_ok($$select public.resume_camera_monitoring('d5133000-0000-4000-8000-000000000001')$$,
  'P0001', 'forbidden: hosted frame processing must be acknowledged before resume',
  'Restore cannot resume using the old activation acknowledgement');
select throws_ok($$select public.set_room_camera('d5131000-0000-4000-8000-000000000002','d5133000-0000-4000-8000-000000000001')$$,
  'P0001', 'conflict: review this camera''s pending detections before moving or removing it',
  'Restoring does not let old webcam detections follow a new assignment');
select throws_ok($$select public.delete_room('d5131000-0000-4000-8000-000000000001')$$,
  'P0001', 'conflict: review or finish this room''s camera detections before deleting it',
  'The old room remains protected after restore until webcam reviews resolve');
select lives_ok($$select public.accept_vision_detection('d5135000-0000-4000-8000-000000000001',
  '[{"inventory_item_id":"d5134000-0000-4000-8000-000000000001","quantity":-1,"confidence":0.9,"user_confirmed":true}]')$$,
  'The existing webcam approval seam still works after removal and restoration');
select is((select quantity_on_hand from public.inventory_items where id = 'd5134000-0000-4000-8000-000000000001'),
  9, 'Webcam approval changes the original room item');
select is((select quantity_on_hand from public.inventory_items where id = 'd5134000-0000-4000-8000-000000000002'),
  20, 'The same product in the prospective new room is untouched');
select lives_ok($$select public.set_room_camera('d5131000-0000-4000-8000-000000000002','d5133000-0000-4000-8000-000000000001')$$,
  'Resolved reviews let setup assign the camera to a new room');
select ok((select status = 'discovered' and room_id = 'd5131000-0000-4000-8000-000000000002'
  and not (device_info ? 'removed_room_id' or device_info ? 'removed_room_name')
  from public.cameras where id = 'd5133000-0000-4000-8000-000000000001'),
  'Assignment clears old removal context without activating monitoring');

select is(public.remove_camera_safely('d5133000-0000-4000-8000-000000000002'), '{"disposition":"removed"}'::jsonb,
  'Inference history also uses retained removal');
select lives_ok($$select public.approve_inference_result_items('d5136000-0000-4000-8000-000000000001',
  '[{"source_index":0,"inventory_item_id":"d5134000-0000-4000-8000-000000000003","quantity":-2}]')$$,
  'Inference approval remains actionable after removal using immutable source_room_id');
select is((select quantity_on_hand from public.inventory_items where id = 'd5134000-0000-4000-8000-000000000003'),
  28, 'The inference delta applies to the original source room');
select is((select source_room_id from public.inference_results where id = 'd5136000-0000-4000-8000-000000000001'),
  'd5131000-0000-4000-8000-000000000003'::uuid, 'Removal and review preserve source-room history');
select is(public.remove_camera_safely('d5133000-0000-4000-8000-000000000006'), '{"disposition":"removed"}'::jsonb,
  'A camera with reviewed starting-stock history is retained');
select lives_ok($$select public.restore_camera('d5133000-0000-4000-8000-000000000008')$$,
  'Ordinary dismissed discoveries use the same restoration seam');
select is((select device_info from public.cameras where id = 'd5133000-0000-4000-8000-000000000008'),
  '{"agent_identity":"mac:dismissed"}'::jsonb, 'Restoring a discovery keeps its stable identity');
select lives_ok($$select public.restore_camera('d5133000-0000-4000-8000-000000000008')$$,
  'Restoring twice is a no-op rather than reactivating a device');

reset role;
select is((select receipt from public.camera_stock_reviews where id = 'd5138000-0000-4000-8000-000000000001'),
  '{"replayed":false}'::jsonb, 'Starting-stock review receipts survive camera removal');
select is((select status::text from public.cameras where id = 'd5133000-0000-4000-8000-000000000007'),
  'discovered', 'The foreign camera remains unchanged');
select is((select snapshot_url from public.camera_events where id = 'd5135000-0000-4000-8000-000000000001'),
  'https://example.test/evidence.jpg', 'Reviewed webcam evidence remains in history after camera reuse');
select * from finish();
rollback;
