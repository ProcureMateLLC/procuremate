-- WS14-T3: the retired text-v1 catalog path preserves a review question even
-- with valid capture provenance and automatic application enabled.
\i supabase/tests/setup.sql
begin;
select plan(10);

do $$
declare
  v_org uuid; v_owner uuid; v_location uuid; v_room uuid; v_agent uuid;
  v_camera uuid; v_canonical uuid; v_item uuid; v_result uuid;
  v_box jsonb := '{"x":0.1,"y":0.2,"width":0.3,"height":0.4}'::jsonb;
begin
  perform set_config('request.jwt.claim.role', 'service_role', true);
  select org_id, user_id into v_org, v_owner
    from test_make_camera_org('RetiredCatalogReview');
  insert into public.locations (organization_id, name)
    values (v_org, 'Building') returning id into v_location;
  insert into public.rooms (organization_id, location_id, name)
    values (v_org, v_location, 'Supply') returning id into v_room;
  insert into public.agents (organization_id, name, token_hash, status)
    values (v_org, 'Desktop', 'retired-catalog-test-token', 'online') returning id into v_agent;
  insert into public.cameras (
    organization_id, label, connection_type, status, agent_ref, needs_credentials,
    frame_egress_acknowledged_at, frame_egress_acknowledged_by
  ) values (v_org, 'Supply', 'rtsp', 'active', v_agent, false, now(), v_owner)
    returning id into v_camera;
  update public.cameras set room_id = v_room where id = v_camera;
  insert into public.zones (organization_id, camera_id, label, bounding_box)
    values (v_org, v_camera, 'Inventory area', v_box);
  insert into public.canonical_items (canonical_name, vertical, category, unit_of_measure)
    values ('Soap', 'other', 'supplies', 'bottle') returning id into v_canonical;
  insert into public.inventory_items (
    organization_id, room_id, canonical_item_id, display_name, quantity_on_hand
  ) values (v_org, v_room, v_canonical, 'Soap', 10) returning id into v_item;
  insert into public.org_settings (organization_id, key, value)
    values (v_org, 'vision.auto_apply_enabled', 'true'::jsonb)
    on conflict (organization_id, key) do update set value = excluded.value;

  -- Exact routeAgentResult output for a legacy confident_change hint: the
  -- requested take is retained in review, while the stock delta is zero.
  insert into public.inference_results (
    organization_id, camera_id, agent_ref, source_room_id, captured_at,
    agent_request_id, summary, deltas, status, monitoring_config_revision,
    source_monitoring_box, catalog_version, catalog_model, catalog_policy_id
  ) values (
    v_org, v_camera, v_agent, v_room, now(), 'retired-catalog-request',
    '{
      "contract":"text-v1",
      "event_type":"unresolved_activity",
      "subject":"Soap",
      "review":{"item_name":"Soap","quantity":2,"direction":"taken"},
      "display_text":"Something changed on this shelf and the camera needs one quick answer.",
      "review_reason":"action_unknown",
      "needs_backend_correlation":true
    }'::jsonb,
    '[{
      "inventory_item_id":null,
      "class_name":"Soap",
      "quantity":0,
      "confidence":0,
      "user_confirmed":false,
      "machine_corroborated":false,
      "event_evidence_verified":false,
      "quantity_basis":"unknown",
      "inventory_delta_direction":"none"
    }]'::jsonb,
    'pending', public.camera_monitoring_config_revision(v_room, v_box), v_box,
    null, null, null
  ) returning id into v_result;
  perform set_config('test.retired_catalog.result', v_result::text, true);
  perform set_config('test.retired_catalog.item', v_item::text, true);
end $$;

select ok(
  (select source_room_id = c.room_id
    and r.source_monitoring_box = z.bounding_box
    and r.monitoring_config_revision =
      public.camera_monitoring_config_revision(c.room_id, z.bounding_box)
    from public.inference_results r
    join public.cameras c on c.id = r.camera_id and c.agent_ref = r.agent_ref
    join public.zones z on z.camera_id = c.id
    where r.id = current_setting('test.retired_catalog.result')::uuid),
  'the legacy question has current room, owner, monitoring box and revision'
);
select ok(
  (select catalog_version is null and catalog_model is null and catalog_policy_id is null
    from public.inference_results
    where id = current_setting('test.retired_catalog.result')::uuid),
  'only the retired catalog identities are absent'
);

set local role service_role;
select lives_ok(
  $$select public.apply_inference_result(current_setting('test.retired_catalog.result')::uuid)$$,
  'the retired catalog question passes the normal result gate'
);
reset role;
select is(
  (select status from public.inference_results
    where id = current_setting('test.retired_catalog.result')::uuid),
  'needs_review',
  'a valid capture with a retired catalog waits for a person'
);
select is(
  (select summary->'review' from public.inference_results
    where id = current_setting('test.retired_catalog.result')::uuid),
  '{"item_name":"Soap","quantity":2,"direction":"taken"}'::jsonb,
  'the old product, quantity and direction remain review hints'
);
select is(
  (select pending_deltas from public.inference_results
    where id = current_setting('test.retired_catalog.result')::uuid),
  (select deltas from public.inference_results
    where id = current_setting('test.retired_catalog.result')::uuid),
  'the gate preserves the zero sentinel as the pending review decision'
);
select is(
  (select quantity_on_hand from public.inventory_items
    where id = current_setting('test.retired_catalog.item')::uuid),
  10,
  'automatic application never subtracts the hinted take'
);

set local role service_role;
select lives_ok(
  $$select public.apply_inference_result(current_setting('test.retired_catalog.result')::uuid)$$,
  'replaying the same stored result is safe'
);
reset role;
select is(
  (select status from public.inference_results
    where id = current_setting('test.retired_catalog.result')::uuid),
  'needs_review',
  'a replay does not approve the unanswered question'
);
select is(
  (select quantity_on_hand from public.inventory_items
    where id = current_setting('test.retired_catalog.item')::uuid),
  10,
  'a replay still leaves the authoritative count unchanged'
);

select * from finish();
rollback;
