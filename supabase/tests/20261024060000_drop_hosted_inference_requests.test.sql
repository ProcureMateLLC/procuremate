-- 20261024060000 drops the retired hosted inference transport. The table and its
-- four RPCs are gone, no function body still names the table (plpgsql is
-- late-bound, so a leftover reference would only fail at runtime), and the
-- functions that used to read it keep working without it.
\i supabase/tests/setup.sql
begin;
select plan(11);

select hasnt_table('public', 'hosted_inference_requests', 'the hosted transport table is dropped');
select hasnt_function('public', 'begin_hosted_inference_request', array['uuid', 'uuid', 'text'],
  'the hosted lease claim RPC is dropped');
select hasnt_function('public', 'complete_hosted_inference_request',
  array['uuid', 'uuid', 'text', 'uuid', 'jsonb'], 'the hosted completion RPC is dropped');
select hasnt_function('public', 'release_hosted_inference_request',
  array['uuid', 'uuid', 'text', 'uuid'], 'the hosted release RPC is dropped');
select hasnt_function('public', 'cleanup_hosted_inference_requests',
  array['timestamp with time zone', 'integer'], 'the hosted cleanup RPC is dropped');
select is(
  (select count(*)::integer from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname not in ('pg_catalog', 'information_schema')
      and p.prosrc ilike '%hosted_inference_request%'),
  0,
  'no function body still reads or calls the hosted transport'
);
select has_function('public', 'remove_camera_safely', array['uuid'], 'camera removal remains');
select has_function('public', 'reassociate_saved_camera',
  array['uuid', 'uuid', 'uuid', 'uuid', 'jsonb', 'jsonb', 'jsonb'], 'saved-camera reconnect remains');
select has_trigger('public', 'rooms', 'guard_room_pending_inference_delete',
  'the room deletion guard remains');

do $$
declare v_org uuid; v_owner uuid; v_building uuid;
begin
  perform set_config('request.jwt.claim.role', 'service_role', true);
  select org_id, user_id into v_org, v_owner from test_make_camera_org('HostedDrop');
  insert into public.locations(organization_id, name) values (v_org, 'Building') returning id into v_building;
  insert into public.rooms(id, organization_id, location_id, name) values
    ('d6220000-0000-4000-8000-000000000001', v_org, v_building, 'Camera room'),
    ('d6220000-0000-4000-8000-000000000002', v_org, v_building, 'Earlier room');
  insert into public.agents(id, organization_id, token_hash, status) values
    ('d6221000-0000-4000-8000-000000000001', v_org, 'hosted-drop-agent', 'online');
  insert into public.cameras(id, organization_id, label, status, connection_type, agent_ref,
    room_id, frame_egress_acknowledged_at, frame_egress_acknowledged_by) values
    ('d6222000-0000-4000-8000-000000000001', v_org, 'Shelf', 'active', 'rtsp',
      'd6221000-0000-4000-8000-000000000001', 'd6220000-0000-4000-8000-000000000001', now(), v_owner);
  -- A reading captured while the camera watched the earlier room still waits.
  insert into public.inference_results(id, organization_id, camera_id, source_room_id, captured_at,
    status, pending_deltas) values
    ('d6223000-0000-4000-8000-000000000001', v_org, 'd6222000-0000-4000-8000-000000000001',
      'd6220000-0000-4000-8000-000000000002', now(), 'needs_review', '[]');
end $$;

select throws_ok(
  $$delete from public.rooms where id = 'd6220000-0000-4000-8000-000000000002'$$,
  'P0001',
  'conflict: review or finish this room''s camera detections before deleting it',
  'a room with a waiting camera reading still cannot be deleted'
);
select is(
  (select count(*)::integer from public.rooms where id = 'd6220000-0000-4000-8000-000000000002'),
  1,
  'the refused room deletion left the room in place'
);

select * from finish();
rollback;
