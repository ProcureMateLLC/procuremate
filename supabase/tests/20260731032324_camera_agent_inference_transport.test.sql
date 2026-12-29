-- 20260731172826 added the hosted inference transport and inference_results'
-- storage-object thumbnail path. The transport (hosted_inference_requests and
-- its RPCs) was dropped in 20261024060000 and is covered by that migration's
-- test; the thumbnail_path contract remains and is checked here.
\i supabase/tests/setup.sql
begin;
select plan(6);

select has_column(
  'public',
  'inference_results',
  'thumbnail_path',
  'inference results persist a storage object path'
);
select has_column(
  'public',
  'inference_results',
  'thumbnail_url',
  'thumbnail_url remains temporarily for compatibility reads'
);
select col_has_check(
  'public',
  'inference_results',
  'thumbnail_path',
  'thumbnail_path rejects long-lived URL values'
);

do $$
declare
  v_org uuid;
  v_owner uuid;
  v_agent uuid := gen_random_uuid();
  v_camera uuid := gen_random_uuid();
begin
  set local role postgres;
  perform set_config('request.jwt.claim.role', 'service_role', true);
  select org_id, user_id into v_org, v_owner from test_make_camera_org('thumbnail_path');
  insert into public.agents (id, organization_id, token_hash, status)
  values (v_agent, v_org, 'thumbnail-agent', 'online');
  insert into public.cameras
    (id, organization_id, label, connection_type, status, agent_ref,
     needs_credentials, frame_egress_acknowledged_at,
     frame_egress_acknowledged_by)
  values (v_camera, v_org, 'Thumbnail camera', 'rtsp', 'active', v_agent, false, now(), v_owner);

  perform set_config('test.thumb.org', v_org::text, true);
  perform set_config('test.thumb.agent', v_agent::text, true);
  perform set_config('test.thumb.camera', v_camera::text, true);
end $$;

set local role postgres;
select throws_ok(
  format(
    $$insert into public.inference_results
      (camera_id, organization_id, agent_ref, captured_at, thumbnail_path)
      values (%L::uuid, %L::uuid, %L::uuid, now(), 'https://signed.example/thumb.jpg')$$,
    current_setting('test.thumb.camera'),
    current_setting('test.thumb.org'),
    current_setting('test.thumb.agent')
  ),
  '23514',
  null,
  'thumbnail_path cannot store a long-lived signed URL'
);
select throws_ok(
  format(
    $$insert into public.inference_results
      (camera_id, organization_id, agent_ref, captured_at, thumbnail_path)
      values (
        %L::uuid,
        %L::uuid,
        %L::uuid,
        now(),
        '/storage/v1/object/sign/camera-thumbnails/thumb.jpg?token=secret'
      )$$,
    current_setting('test.thumb.camera'),
    current_setting('test.thumb.org'),
    current_setting('test.thumb.agent')
  ),
  '23514',
  null,
  'thumbnail_path rejects relative-looking signed storage URLs'
);
select throws_ok(
  format(
    $$insert into public.inference_results
      (camera_id, organization_id, agent_ref, captured_at, thumbnail_path)
      values (%L::uuid, %L::uuid, %L::uuid, now(), '')$$,
    current_setting('test.thumb.camera'),
    current_setting('test.thumb.org'),
    current_setting('test.thumb.agent')
  ),
  '23514',
  null,
  'thumbnail_path rejects an empty object key'
);

select * from finish();
rollback;
