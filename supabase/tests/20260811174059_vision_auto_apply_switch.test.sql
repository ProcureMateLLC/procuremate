-- vision.auto_apply_enabled: automatic camera writes are opt-in, per organization.
--
-- The sibling file (20260801000000) proves what evidence a delta needs. This one
-- proves that evidence alone is not enough — an organization has to have said yes.
-- The delta used throughout is deliberately the strongest one the gate can see:
-- exact catalog match, machine corroborated, evidence verified, base units,
-- confidence 0.99. If it routes to review, the switch is the only reason.

\i supabase/tests/setup.sql
begin;
select plan(9);

do $$
declare
  v_org uuid;
  v_owner uuid;
  v_location uuid := gen_random_uuid();
  v_room uuid := gen_random_uuid();
  v_agent uuid := gen_random_uuid();
  v_camera uuid := gen_random_uuid();
  v_catalog uuid := gen_random_uuid();
  v_item uuid := gen_random_uuid();
begin
  set local role postgres;
  perform set_config('request.jwt.claim.role', 'service_role', true);
  select org_id, user_id into v_org, v_owner
    from test_make_camera_org('vision_auto_apply_switch');

  insert into public.locations (id, organization_id, name)
  values (v_location, v_org, 'Switch Test Building');
  insert into public.rooms (id, organization_id, location_id, name)
  values (v_room, v_org, v_location, 'Stockroom');
  insert into public.agents (id, organization_id, name, token_hash, status)
  values (v_agent, v_org, 'Switch Helper', 'vision-auto-apply-switch', 'offline');
  insert into public.cameras (
    id, organization_id, label, connection_type, status, agent_ref,
    needs_credentials, frame_egress_acknowledged_at, frame_egress_acknowledged_by
  ) values (
    v_camera, v_org, 'Switch Camera', 'rtsp', 'active', v_agent,
    false, now(), v_owner
  );
  update public.cameras set room_id=v_room where id=v_camera;

  insert into public.canonical_items
    (id, canonical_name, alt_names, vertical, category)
  values (v_catalog, 'Hand Sanitizer', array[]::text[], 'nursing_home', 'supplies');
  insert into public.inventory_items (
    id, organization_id, canonical_item_id, display_name, room_id,
    quantity_on_hand, removed_at
  ) values (v_item, v_org, v_catalog, 'Hand Sanitizer', v_room, 10, null);

  perform set_config('test.switch.org', v_org::text, true);
  perform set_config('test.switch.owner', v_owner::text, true);
  perform set_config('test.switch.room', v_room::text, true);
  perform set_config('test.switch.camera', v_camera::text, true);
  perform set_config('test.switch.item', v_item::text, true);
end $$;

-- ---------------------------------------------------------------------------
-- This fixture org has NO setting row at all, which is the interesting case: an
-- organization created after this migration inherits the default rather than a
-- seeded row, so "off" has to hold on absence, not just on an explicit false.
-- Every assertion below therefore tests the fail-closed path.
-- ---------------------------------------------------------------------------

select is(
  (select count(*)::integer from public.org_settings
    where organization_id = current_setting('test.switch.org')::uuid
      and key = 'vision.auto_apply_enabled'),
  0,
  'the fixture organization has never been told about automatic writes'
);

-- ---------------------------------------------------------------------------
-- Off: the strongest possible evidence still routes to a human.
-- ---------------------------------------------------------------------------

do $$
declare v_result uuid := gen_random_uuid();
begin
  set local role postgres;
  insert into public.inference_results
    (id, camera_id, organization_id, source_room_id, captured_at, deltas, status)
  values (
    v_result, current_setting('test.switch.camera')::uuid,
    current_setting('test.switch.org')::uuid,
    current_setting('test.switch.room')::uuid, now(),
    jsonb_build_array(jsonb_build_object(
      'class_name', 'Hand Sanitizer', 'quantity', 3, 'confidence', 0.99,
      'machine_corroborated', true, 'event_evidence_verified', true,
      'quantity_basis', 'base_units'
    )), 'pending'
  );
  perform set_config('test.switch.while_off', v_result::text, true);
end $$;

set local role service_role;
select public.apply_inference_result(current_setting('test.switch.while_off')::uuid);
set local role postgres;

select is(
  (select status from public.inference_results
    where id = current_setting('test.switch.while_off')::uuid),
  'needs_review',
  'with the switch off, fully corroborated evidence still routes to review'
);

select is(
  (select quantity_on_hand from public.inventory_items
    where id = current_setting('test.switch.item')::uuid),
  10,
  'with the switch off, authoritative inventory is untouched'
);

select is(
  (select count(*)::integer from public.inventory_changes
    where inference_result_id = current_setting('test.switch.while_off')::uuid),
  0,
  'with the switch off, no ledger entry is written'
);

select is(
  (select jsonb_array_length(pending_deltas) from public.inference_results
    where id = current_setting('test.switch.while_off')::uuid),
  1,
  'the withheld delta is preserved for the reviewer rather than discarded'
);

-- ---------------------------------------------------------------------------
-- On: the same evidence now writes. This is what proves the switch is the only
-- thing that changed — same camera, same room, same item, same delta shape.
-- ---------------------------------------------------------------------------

do $$
declare v_result uuid := gen_random_uuid();
begin
  set local role postgres;
  insert into public.org_settings (organization_id, key, value)
  values (current_setting('test.switch.org')::uuid, 'vision.auto_apply_enabled', 'true'::jsonb)
  on conflict (organization_id, key) do update set value = excluded.value;

  insert into public.inference_results
    (id, camera_id, organization_id, source_room_id, captured_at, deltas, status)
  values (
    v_result, current_setting('test.switch.camera')::uuid,
    current_setting('test.switch.org')::uuid,
    current_setting('test.switch.room')::uuid, now(),
    jsonb_build_array(jsonb_build_object(
      'class_name', 'Hand Sanitizer', 'quantity', 3, 'confidence', 0.99,
      'machine_corroborated', true, 'event_evidence_verified', true,
      'quantity_basis', 'base_units'
    )), 'pending'
  );
  perform set_config('test.switch.while_on', v_result::text, true);
end $$;

set local role service_role;
select public.apply_inference_result(current_setting('test.switch.while_on')::uuid);
set local role postgres;

select is(
  (select status from public.inference_results
    where id = current_setting('test.switch.while_on')::uuid),
  'approved',
  'with the switch on, the same corroborated evidence auto-applies'
);

select is(
  (select quantity_on_hand from public.inventory_items
    where id = current_setting('test.switch.item')::uuid),
  13,
  'with the switch on, the delta reaches authoritative inventory'
);

-- ---------------------------------------------------------------------------
-- Since the autonomous-mode guards migration (PM-497), only
-- set_camera_autonomous_mode writes the switch, with its owner/manager check and
-- audit row. The normal settings seam refuses the key outright, so an admin can
-- neither flip it there nor store a truthy-looking string in it.
-- ---------------------------------------------------------------------------

do $$
begin
  set local role postgres;
  perform test_set_auth_uid(current_setting('test.switch.owner')::uuid);
  perform set_config('request.jwt.claim.role', 'authenticated', true);
end $$;

select throws_ok(
  $$select public.set_org_setting('vision.auto_apply_enabled', 'false'::jsonb)$$,
  'invalid: unknown setting key vision.auto_apply_enabled',
  'set_org_setting no longer reaches the automatic-write switch'
);

select is(
  (select value from public.org_settings
    where organization_id = current_setting('test.switch.org')::uuid
      and key = 'vision.auto_apply_enabled'),
  'true'::jsonb,
  'the refused write leaves the switch as it was'
);

rollback;
