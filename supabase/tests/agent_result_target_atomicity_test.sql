\i supabase/tests/setup.sql
begin;
select plan(22);

select has_column(
  'public',
  'inference_results',
  'monitoring_config_revision',
  'results retain their capture-time monitoring revision'
);
select has_column(
  'public',
  'inference_results',
  'source_monitoring_box',
  'results retain their capture-time monitoring rectangle'
);
select has_column(
  'public',
  'inference_results',
  'catalog_version',
  'results retain their capture-time catalog revision'
);
select has_column(
  'public',
  'inference_results',
  'catalog_model',
  'results retain the encoder behind the catalog revision'
);
select has_column(
  'public',
  'inference_results',
  'catalog_policy_id',
  'results retain the calibrated match policy behind the catalog revision'
);

do $$
declare
  v_org uuid;
  v_owner uuid;
  v_location uuid := '91200000-0000-4000-8000-000000000001';
  v_room uuid := '91300000-0000-4000-8000-000000000001';
  v_agent uuid := '91400000-0000-4000-8000-000000000001';
  v_camera uuid := '91500000-0000-4000-8000-000000000001';
  v_catalog uuid := '91600000-0000-4000-8000-000000000001';
  v_item uuid := '91700000-0000-4000-8000-000000000001';
  v_zone uuid := '91800000-0000-4000-8000-000000000001';
begin
  set local role postgres;
  perform set_config('request.jwt.claim.role', 'service_role', true);
  select org_id, user_id into v_org, v_owner
    from test_make_camera_org('agent_result_target_atomicity');

  insert into public.locations (id, organization_id, name)
  values (v_location, v_org, 'Atomic gate building');
  insert into public.agents (id, organization_id, name, token_hash, status)
  values (v_agent, v_org, 'Atomic gate helper', 'atomic-gate-helper-token', 'offline');
  insert into public.cameras (
    id,
    organization_id,
    label,
    connection_type,
    status,
    agent_ref,
    needs_credentials,
    frame_egress_acknowledged_at,
    frame_egress_acknowledged_by
  ) values (
    v_camera,
    v_org,
    'Atomic gate camera',
    'rtsp',
    'active',
    v_agent,
    false,
    now(),
    v_owner
  );
  insert into public.rooms (id, organization_id, location_id, name) values
    (v_room, v_org, v_location, 'Supply room');
  update public.cameras set room_id=v_room where id=v_camera;
  insert into public.zones (
    id,
    camera_id,
    organization_id,
    label,
    bounding_box
  ) values (
    v_zone,
    v_camera,
    v_org,
    'Inventory area',
    '{"x":0.1,"y":0.2,"width":0.3,"height":0.4}'::jsonb
  );
  insert into public.canonical_items (
    id,
    canonical_name,
    alt_names,
    vertical,
    category
  ) values (v_catalog, chr(128512), array[]::text[], 'other', 'supplies');
  insert into public.inventory_items (
    id,
    organization_id,
    canonical_item_id,
    display_name,
    room_id,
    quantity_on_hand,
    removed_at
  ) values (v_item, v_org, v_catalog, chr(128512), v_room, 10, null);
  insert into public.item_appearances (
    id,
    organization_id,
    canonical_item_id,
    embedding,
    embedding_model,
    source,
    created_at
  ) values (
    '92000000-0000-4000-8000-000000000001',
    v_org,
    v_catalog,
    array_fill(0::real, array[64]),
    'clip/test/atomic',
    'item_photo',
    '2026-09-01T12:34:56.789123Z'::timestamptz
  );
  insert into public.org_settings (organization_id, key, value)
  values (v_org, 'vision.auto_apply_enabled', 'true'::jsonb)
  on conflict (organization_id, key) do update set value = excluded.value;

  perform set_config('test.atomic.org', v_org::text, true);
  perform set_config('test.atomic.room', v_room::text, true);
  perform set_config('test.atomic.camera', v_camera::text, true);
  perform set_config('test.atomic.agent', v_agent::text, true);
  perform set_config('test.atomic.item', v_item::text, true);
  perform set_config('test.atomic.zone', v_zone::text, true);
  perform set_config('test.atomic.catalog', v_catalog::text, true);
end $$;

create or replace function public.test_insert_atomic_text_result(
  p_quantity integer default 1,
  p_with_context boolean default true
)
returns uuid
language plpgsql
set search_path = ''
as $$
declare
  v_result uuid := gen_random_uuid();
  v_org uuid := current_setting('test.atomic.org')::uuid;
  v_room uuid := current_setting('test.atomic.room')::uuid;
  v_camera uuid := current_setting('test.atomic.camera')::uuid;
  v_agent uuid := current_setting('test.atomic.agent')::uuid;
  v_box jsonb;
  v_config text;
  v_catalog text;
begin
  select z.bounding_box
    into v_box
    from public.zones z
   where z.id = current_setting('test.atomic.zone')::uuid;
  v_config := public.camera_monitoring_config_revision(v_room, v_box);
  v_catalog := public.camera_catalog_version(
    v_org,
    v_room,
    'clip/test/atomic',
    'match-v1:test'
  );

  insert into public.inference_results (
    id,
    camera_id,
    organization_id,
    agent_ref,
    source_room_id,
    captured_at,
    summary,
    deltas,
    status,
    monitoring_config_revision,
    source_monitoring_box,
    catalog_version,
    catalog_model,
    catalog_policy_id
  ) values (
    v_result,
    v_camera,
    v_org,
    v_agent,
    v_room,
    now(),
    '{"contract":"text-v1","event_type":"shelf_change"}'::jsonb,
    jsonb_build_array(jsonb_build_object(
      'class_name', chr(128512),
      'quantity', p_quantity,
      'confidence', 0.99,
      'machine_corroborated', true,
      'event_evidence_verified', true,
      'quantity_basis', 'base_units'
    )),
    'pending',
    case when p_with_context then v_config end,
    case when p_with_context then v_box end,
    case when p_with_context then v_catalog end,
    case when p_with_context then 'clip/test/atomic' end,
    case when p_with_context then 'match-v1:test' end
  );
  return v_result;
end;
$$;

select is(
  public.camera_monitoring_config_revision(
    '91300000-0000-4000-8000-000000000001',
    '{"x":0.1,"y":0.2,"width":0.3,"height":0.4}'::jsonb
  ),
  'monitoring-v1:91300000-0000-4000-8000-000000000001:100000000:200000000:300000000:400000000',
  'SQL monitoring revision is identical to the TypeScript nanoframe contract'
);

select is(
  public.camera_catalog_version(
    current_setting('test.atomic.org')::uuid,
    current_setting('test.atomic.room')::uuid,
    'clip/test/atomic',
    'match-v1:test'
  ),
  'f6cfc995dbf0ca5b9f91164ce14d12f1',
  'SQL catalog hash matches Node for policy, non-BMP name, and microsecond timestamp'
);

do $$
declare v_result uuid;
begin
  v_result := public.test_insert_atomic_text_result(1, true);
  perform set_config('test.atomic.valid', v_result::text, true);
end $$;
set local role service_role;
select public.apply_inference_result(current_setting('test.atomic.valid')::uuid);
set local role postgres;

select is(
  (select status from public.inference_results
    where id = current_setting('test.atomic.valid')::uuid),
  'approved',
  'an unchanged capture target and catalog may reach the mature evidence gate'
);
select is(
  (select quantity_on_hand from public.inventory_items
    where id = current_setting('test.atomic.item')::uuid),
  11,
  'the unchanged text result applies exactly once'
);

do $$
declare v_result uuid;
begin
  v_result := public.test_insert_atomic_text_result(2, true);
  perform set_config('test.atomic.box_stale', v_result::text, true);
  update public.zones
     set bounding_box = '{"x":0.11,"y":0.2,"width":0.3,"height":0.4}'::jsonb
   where id = current_setting('test.atomic.zone')::uuid;
end $$;
set local role service_role;
select public.apply_inference_result(current_setting('test.atomic.box_stale')::uuid);
set local role postgres;

select is(
  (select status from public.inference_results
    where id = current_setting('test.atomic.box_stale')::uuid),
  'needs_review',
  'an admin monitoring-area edit parks the queued result'
);
select is(
  (select quantity_on_hand from public.inventory_items
    where id = current_setting('test.atomic.item')::uuid),
  11,
  'a stale monitoring-area result cannot change inventory'
);
update public.zones
   set bounding_box = '{"x":0.1,"y":0.2,"width":0.3,"height":0.4}'::jsonb
 where id = current_setting('test.atomic.zone')::uuid;

do $$
declare v_result uuid;
begin
  v_result := public.test_insert_atomic_text_result(2, true);
  perform set_config('test.atomic.room_stale', v_result::text, true);
  perform set_config('procuremate.camera_assignment_rpc', '1', true);
  update public.cameras set room_id=null where room_id=current_setting('test.atomic.room')::uuid;
  perform set_config('procuremate.camera_assignment_rpc', '', true);
end $$;
set local role service_role;
select public.apply_inference_result(current_setting('test.atomic.room_stale')::uuid);
set local role postgres;

select is(
  (select status from public.inference_results
    where id = current_setting('test.atomic.room_stale')::uuid),
  'needs_review',
  'a camera reassignment parks the queued result'
);
select is(
  (select quantity_on_hand from public.inventory_items
    where id = current_setting('test.atomic.item')::uuid),
  11,
  'a stale room result cannot change inventory'
);
select set_config('procuremate.camera_assignment_rpc', '1', true);
update public.cameras set room_id=current_setting('test.atomic.room')::uuid where id=current_setting('test.atomic.camera')::uuid;
select set_config('procuremate.camera_assignment_rpc', '', true);

do $$
declare v_result uuid;
begin
  v_result := public.test_insert_atomic_text_result(2, true);
  perform set_config('test.atomic.rename_stale', v_result::text, true);
  update public.inventory_items
     set display_name = chr(128513)
   where id = current_setting('test.atomic.item')::uuid;
end $$;
set local role service_role;
select public.apply_inference_result(current_setting('test.atomic.rename_stale')::uuid);
set local role postgres;

select is(
  (select status from public.inference_results
    where id = current_setting('test.atomic.rename_stale')::uuid),
  'needs_review',
  'a product rename invalidates the capture-time catalog'
);
select is(
  (select quantity_on_hand from public.inventory_items
    where id = current_setting('test.atomic.item')::uuid),
  11,
  'a rename-stale result cannot change inventory'
);
update public.inventory_items
   set display_name = chr(128512)
 where id = current_setting('test.atomic.item')::uuid;

do $$
declare v_result uuid;
begin
  v_result := public.test_insert_atomic_text_result(2, true);
  perform set_config('test.atomic.enrollment_stale', v_result::text, true);
  insert into public.item_appearances (
    id,
    organization_id,
    canonical_item_id,
    embedding,
    embedding_model,
    source,
    created_at
  ) values (
    '92000000-0000-4000-8000-000000000002',
    current_setting('test.atomic.org')::uuid,
    current_setting('test.atomic.catalog')::uuid,
    array_fill(0::real, array[64]),
    'clip/test/atomic',
    'item_photo',
    '2026-09-01T12:35:56.789123Z'::timestamptz
  );
end $$;
set local role service_role;
select public.apply_inference_result(current_setting('test.atomic.enrollment_stale')::uuid);
set local role postgres;

select is(
  (select status from public.inference_results
    where id = current_setting('test.atomic.enrollment_stale')::uuid),
  'needs_review',
  'new appearance enrollment invalidates the capture-time catalog'
);
select is(
  (select quantity_on_hand from public.inventory_items
    where id = current_setting('test.atomic.item')::uuid),
  11,
  'an enrollment-stale result cannot change inventory'
);
delete from public.item_appearances
 where id = '92000000-0000-4000-8000-000000000002';

do $$
declare v_result uuid;
begin
  v_result := public.test_insert_atomic_text_result(2, false);
  perform set_config('test.atomic.missing_context', v_result::text, true);
end $$;
set local role service_role;
select public.apply_inference_result(current_setting('test.atomic.missing_context')::uuid);
set local role postgres;

select is(
  (select status from public.inference_results
    where id = current_setting('test.atomic.missing_context')::uuid),
  'needs_review',
  'an older text-v1 row without capture identities fails closed'
);

do $$
declare v_result uuid := gen_random_uuid();
begin
  insert into public.inference_results (
    id,
    camera_id,
    organization_id,
    agent_ref,
    source_room_id,
    captured_at,
    summary,
    deltas,
    status
  ) values (
    v_result,
    current_setting('test.atomic.camera')::uuid,
    current_setting('test.atomic.org')::uuid,
    current_setting('test.atomic.agent')::uuid,
    current_setting('test.atomic.room')::uuid,
    now(),
    '{"event_type":"legacy_photo"}'::jsonb,
    jsonb_build_array(jsonb_build_object(
      'class_name', chr(128512),
      'quantity', 1,
      'confidence', 0.99,
      'machine_corroborated', true,
      'event_evidence_verified', true,
      'quantity_basis', 'base_units'
    )),
    'pending'
  );
  perform set_config('test.atomic.legacy', v_result::text, true);
end $$;
set local role service_role;
select public.apply_inference_result(current_setting('test.atomic.legacy')::uuid);
set local role postgres;

select is(
  (select status from public.inference_results
    where id = current_setting('test.atomic.legacy')::uuid),
  'approved',
  'legacy non-text rows retain the existing evidence-gate semantics'
);
select is(
  (select quantity_on_hand from public.inventory_items
    where id = current_setting('test.atomic.item')::uuid),
  12,
  'legacy compatibility still applies one attributable delta'
);

select ok(
  not exists (
    select 1
      from pg_proc p
      cross join lateral aclexplode(
        coalesce(p.proacl, acldefault('f', p.proowner))
      ) privilege
     where p.oid = 'public.apply_inference_result_validated_core(uuid)'::regprocedure
       and privilege.grantee = 0
       and privilege.privilege_type = 'EXECUTE'
  )
    and not has_function_privilege(
      'service_role',
      'public.apply_inference_result_validated_core(uuid)',
      'EXECUTE'
    ),
  'only the atomic wrapper can call the old automatic gate core'
);

select ok(
  pg_get_functiondef('camera_attribution.legacy_apply(uuid)'::regprocedure)
    ~* 'lock[[:space:]]+table[[:space:]]+public[.]inventory_items,[[:space:]]*public[.]item_appearances[[:space:]]+in[[:space:]]+share[[:space:]]+row[[:space:]]+exclusive[[:space:]]+mode'
    and pg_get_functiondef('camera_attribution.legacy_apply(uuid)'::regprocedure)
      ~* 'from[[:space:]]+public[.]inventory_items(.|[[:space:]])*for[[:space:]]+update',
  'the gate blocks catalog phantoms and retains deterministic row locking'
);

drop function public.test_insert_atomic_text_result(integer, boolean);
select * from finish();
rollback;
