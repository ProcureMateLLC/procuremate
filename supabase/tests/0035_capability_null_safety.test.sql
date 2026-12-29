\i supabase/tests/setup.sql
begin;
select plan(30);

-- =============================================================================
-- Part A: role_has_capability self-tests (4 assertions)
-- The function MUST never return NULL.
-- =============================================================================

-- Setup: an org with one owner. role_has_capability answers only for the caller
-- (p_user = auth.uid()), so set the JWT claim to this owner before asking. Role
-- stays postgres so the role_capabilities mutations below still run.
do $$
declare v_org uuid; v_user uuid;
begin
  select org_id, user_id into v_org, v_user from test_make_camera_org('null_safety_a');
  perform set_config('request.jwt.claim.sub', v_user::text, true);
  perform set_config('request.jwt.claims',
    json_build_object('sub', v_user, 'role', 'authenticated')::text, true);
end $$;

select is(
  role_has_capability((select id from users where organization_id = (select id from organizations where name = 'null_safety_a') limit 1), 'inventory.create'),
  true,
  'role_has_capability returns true for a seeded capability'
);

-- Case 1: capability row missing entirely
do $$
declare v_user uuid;
begin
  v_user := (select id from users where organization_id = (select id from organizations where name = 'null_safety_a') limit 1);
  delete from role_capabilities where role = 'owner' and capability = 'inventory.create';
end $$;

select is(
  role_has_capability((select id from users where organization_id = (select id from organizations where name = 'null_safety_a') limit 1), 'inventory.create'),
  false,
  'role_has_capability returns false (not NULL) when capability row deleted'
);

-- Restore for downstream tests
insert into role_capabilities (role, capability, granted) values ('owner', 'inventory.create', true)
  on conflict do nothing;

-- Case 2: capability row exists with granted=false
update role_capabilities set granted = false where role = 'owner' and capability = 'inventory.create';
select is(
  role_has_capability((select id from users where organization_id = (select id from organizations where name = 'null_safety_a') limit 1), 'inventory.create'),
  false,
  'role_has_capability returns false when granted=false'
);
update role_capabilities set granted = true where role = 'owner' and capability = 'inventory.create';

-- Case 3: unknown capability key (no row exists for it)
select is(
  role_has_capability((select id from users where organization_id = (select id from organizations where name = 'null_safety_a') limit 1), 'nonexistent.capability'),
  false,
  'role_has_capability returns false for an unknown capability key'
);

-- =============================================================================
-- Part B: every gated RPC denies on missing capability row (14 assertions)
-- =============================================================================

-- For each previously-unsafe RPC, the pattern is:
--   1. Seed the org/user/fixtures needed to reach the body
--   2. DELETE the role_capabilities row for the capability the RPC checks
--   3. Call the RPC; assert it raises 'forbidden: capability'
--   4. Restore the row for downstream tests
--
-- We use one shared org+owner+vendor+item set across the 14 tests for brevity.

do $$
declare v_org uuid; v_user uuid; v_item uuid; v_canonical uuid; v_vendor uuid; v_invoice uuid; v_event uuid; v_conflict uuid; v_rec_active uuid; v_rec_snoozed uuid; v_proposal uuid; v_camera uuid; v_location uuid;
begin
  set local role postgres;
  select org_id, user_id into v_org, v_user from test_make_camera_org('null_safety_b');

  insert into canonical_items (canonical_name, vertical, category)
    values ('Test Gloves B', 'other', 'consumable') returning id into v_canonical;
  insert into inventory_items (organization_id, canonical_item_id, display_name, quantity_on_hand)
    values (v_org, v_canonical, 'Test Gloves B', 10) returning id into v_item;
  insert into vendors (organization_id, name) values (v_org, 'V B') returning id into v_vendor;
  insert into invoices (organization_id, vendor_name, invoice_date, review_status)
    values (v_org, 'V B', '2026-05-01', 'pending') returning id into v_invoice;
  insert into cameras (organization_id, label, connection_type, status)
    values (v_org, 'Cam B', 'rtsp', 'paused') returning id into v_camera;
  insert into locations (organization_id, name)
    values (v_org, 'Building B') returning id into v_location;
  -- Part A intentionally left an authenticated JWT claim active. Model the
  -- one-shot authorization that set_room_camera uses; the trigger consumes it.
  perform set_config('procuremate.camera_assignment_rpc', '1', true);
  with added_room as (insert into rooms (organization_id, location_id, name) values (v_org, v_location, 'Supply room B') returning id)
  update public.cameras set room_id=added_room.id from added_room where cameras.id=v_camera;
  insert into camera_events (organization_id, camera_id, status, triggered_at)
    values (v_org, v_camera, 'needs_review', now()) returning id into v_event;
  insert into inventory_conflicts (organization_id, inventory_item_id, conflict_type, value_a, value_b)
    values (v_org, v_item, 'vision_vs_chat', '{"count":10}'::jsonb, '{"count":7}'::jsonb)
    returning id into v_conflict;
  insert into recommendations
    (organization_id, inventory_item_id, suggested_vendor_id,
     suggested_unit_price, suggested_landed_cost, kind, why, status)
    values (v_org, v_item, v_vendor, 5.0, 6.0, 'exact_match', 'cheaper', 'active')
    returning id into v_rec_active;
  insert into recommendations
    (organization_id, inventory_item_id, suggested_vendor_id,
     suggested_unit_price, suggested_landed_cost, kind, why, status, snoozed_until)
    values (v_org, v_item, v_vendor, 5.0, 6.0, 'exact_match', 'cheaper', 'snoozed', now() + interval '3 days')
    returning id into v_rec_snoozed;
  insert into reorder_threshold_proposals (organization_id, inventory_item_id, suggested_value, basis, status)
    values (v_org, v_item, 5, '{}'::jsonb, 'pending') returning id into v_proposal;

  perform test_set_auth_uid(v_user);
end $$;

-- B1: create_inventory_item (inventory.create)
do $$ begin set local role postgres;
  delete from role_capabilities where role = 'owner' and capability = 'inventory.create';
end $$;
select throws_ok(
  $f$select create_inventory_item(
    (select id from canonical_items where canonical_name='Test Gloves B'),
    'Should not write', 0, 'manual'::inventory_change_source_t, null
  )$f$,
  'P0001', 'forbidden: capability',
  'create_inventory_item denies on missing capability row'
);
do $$ begin set local role postgres;
  insert into role_capabilities (role, capability, granted) values ('owner', 'inventory.create', true)
    on conflict do nothing;
end $$;

-- B2: apply_inventory_change_v2 (inventory.adjust)
do $$ begin set local role postgres;
  delete from role_capabilities where role = 'owner' and capability = 'inventory.adjust';
end $$;
select throws_ok(
  $f$select apply_inventory_change_v2(
    (select id from inventory_items where organization_id=(select id from organizations where name='null_safety_b') limit 1),
    1, 'manual'::inventory_change_source_t, '{"kind":"user_stated","ref_id":null}'::jsonb
  )$f$,
  'P0001', 'forbidden: capability',
  'apply_inventory_change_v2 denies on missing capability row'
);
-- Don't restore inventory.adjust yet — B3-B5 also test it.

-- B3: update_inventory_metadata (inventory.adjust)
select throws_ok(
  $f$select update_inventory_metadata(
    (select id from inventory_items where organization_id=(select id from organizations where name='null_safety_b') limit 1),
    'New name', null, null, null, null, null
  )$f$,
  'P0001', 'forbidden: capability',
  'update_inventory_metadata denies on missing capability row'
);

-- B4: upsert_item_identifier (inventory.adjust)
select throws_ok(
  $f$select upsert_item_identifier(
    (select id from canonical_items where canonical_name='Test Gloves B'),
    'upc'::identifier_type_t, '123456789012', null, 'test'
  )$f$,
  'P0001', 'forbidden: capability',
  'upsert_item_identifier denies on missing capability row'
);

-- B5: bulk_apply_inventory_changes (inventory.adjust)
select throws_ok(
  $f$select bulk_apply_inventory_changes(jsonb_build_array(
    jsonb_build_object(
      'item', (select id from inventory_items where organization_id=(select id from organizations where name='null_safety_b') limit 1),
      'delta', 1, 'source', 'manual',
      'resolution_proof', jsonb_build_object('kind','user_stated','ref_id', null)
    )
  ))$f$,
  'P0001', 'forbidden: capability',
  'bulk_apply_inventory_changes denies on missing capability row'
);
do $$ begin set local role postgres;
  insert into role_capabilities (role, capability, granted) values ('owner', 'inventory.adjust', true)
    on conflict do nothing;
end $$;

-- B6: soft_remove_inventory_item (inventory.soft_remove)
do $$ begin set local role postgres;
  delete from role_capabilities where role = 'owner' and capability = 'inventory.soft_remove';
end $$;
select throws_ok(
  $f$select soft_remove_inventory_item(
    (select id from inventory_items where organization_id=(select id from organizations where name='null_safety_b') limit 1),
    'test'
  )$f$,
  'P0001', 'forbidden: capability',
  'soft_remove_inventory_item denies on missing capability row'
);
do $$ begin set local role postgres;
  insert into role_capabilities (role, capability, granted) values ('owner', 'inventory.soft_remove', true)
    on conflict do nothing;
end $$;

-- B7: confirm_invoice_parse (invoice.confirm)
do $$ begin set local role postgres;
  delete from role_capabilities where role = 'owner' and capability = 'invoice.confirm';
end $$;
select throws_ok(
  $f$select confirm_invoice_parse(
    (select id from invoices where organization_id=(select id from organizations where name='null_safety_b') limit 1),
    '[]'::jsonb
  )$f$,
  'P0001', 'forbidden: capability',
  'confirm_invoice_parse denies on missing capability row'
);
do $$ begin set local role postgres;
  insert into role_capabilities (role, capability, granted) values ('owner', 'invoice.confirm', true)
    on conflict do nothing;
end $$;

-- B8: accept_vision_detection (vision.accept)
do $$ begin set local role postgres;
  delete from role_capabilities where role = 'owner' and capability = 'vision.accept';
end $$;
select throws_ok(
  $f$select accept_vision_detection(
    (select id from camera_events where organization_id=(select id from organizations where name='null_safety_b') limit 1),
    '[]'::jsonb
  )$f$,
  'P0001', 'forbidden: capability',
  'accept_vision_detection denies on missing capability row'
);
do $$ begin set local role postgres;
  insert into role_capabilities (role, capability, granted) values ('owner', 'vision.accept', true)
    on conflict do nothing;
end $$;

-- B9: resolve_conflict (conflict.resolve)
do $$ begin set local role postgres;
  delete from role_capabilities where role = 'owner' and capability = 'conflict.resolve';
end $$;
select throws_ok(
  $f$select resolve_conflict(
    (select id from inventory_conflicts where organization_id=(select id from organizations where name='null_safety_b') and resolved_at is null limit 1),
    '{"chosen":"a"}'::jsonb
  )$f$,
  'P0001', 'forbidden: capability',
  'resolve_conflict denies on missing capability row'
);
do $$ begin set local role postgres;
  insert into role_capabilities (role, capability, granted) values ('owner', 'conflict.resolve', true)
    on conflict do nothing;
end $$;

-- B10: confirm_reorder_threshold (settings.write)
do $$ begin set local role postgres;
  delete from role_capabilities where role = 'owner' and capability = 'settings.write';
end $$;
select throws_ok(
  $f$select confirm_reorder_threshold(
    (select id from reorder_threshold_proposals where organization_id=(select id from organizations where name='null_safety_b') and status='pending' limit 1),
    7
  )$f$,
  'P0001', 'forbidden: capability',
  'confirm_reorder_threshold denies on missing capability row'
);
do $$ begin set local role postgres;
  insert into role_capabilities (role, capability, granted) values ('owner', 'settings.write', true)
    on conflict do nothing;
end $$;

-- B11: accept_recommendation (recommendation.act)
do $$ begin set local role postgres;
  delete from role_capabilities where role = 'owner' and capability = 'recommendation.act';
end $$;
select throws_ok(
  $f$select accept_recommendation(
    (select id from recommendations where organization_id=(select id from organizations where name='null_safety_b') and status='active' limit 1),
    null
  )$f$,
  'P0001', 'forbidden: capability',
  'accept_recommendation denies on missing capability row'
);

-- B12: dismiss_recommendation (recommendation.act)
select throws_ok(
  $f$select dismiss_recommendation(
    (select id from recommendations where organization_id=(select id from organizations where name='null_safety_b') and status='active' limit 1),
    null
  )$f$,
  'P0001', 'forbidden: capability',
  'dismiss_recommendation denies on missing capability row'
);

-- B13: snooze_recommendation (recommendation.act)
select throws_ok(
  $f$select snooze_recommendation(
    (select id from recommendations where organization_id=(select id from organizations where name='null_safety_b') and status='active' limit 1),
    now() + interval '7 days'
  )$f$,
  'P0001', 'forbidden: capability',
  'snooze_recommendation denies on missing capability row'
);

-- B14: unsnooze_recommendation (recommendation.act)
select throws_ok(
  $f$select unsnooze_recommendation(
    (select id from recommendations where organization_id=(select id from organizations where name='null_safety_b') and status='snoozed' limit 1)
  )$f$,
  'P0001', 'forbidden: capability',
  'unsnooze_recommendation denies on missing capability row'
);
do $$ begin set local role postgres;
  insert into role_capabilities (role, capability, granted) values ('owner', 'recommendation.act', true)
    on conflict do nothing;
end $$;

-- =============================================================================
-- Part C: regression — same RPCs still RAISE when capability row exists with granted=false
-- (12 assertions, one per non-engine gated RPC; bulk_apply gets included)
-- =============================================================================

-- Switch to a new fresh org with full capability seed
do $$
declare v_org uuid; v_user uuid; v_item uuid; v_canonical uuid; v_vendor uuid; v_invoice uuid; v_event uuid; v_conflict uuid; v_rec_active uuid; v_rec_snoozed uuid; v_proposal uuid; v_camera uuid; v_location uuid;
begin
  set local role postgres;
  select org_id, user_id into v_org, v_user from test_make_camera_org('null_safety_c');

  insert into canonical_items (canonical_name, vertical, category)
    values ('Test Gloves C', 'other', 'consumable') returning id into v_canonical;
  insert into inventory_items (organization_id, canonical_item_id, display_name, quantity_on_hand)
    values (v_org, v_canonical, 'Test Gloves C', 10) returning id into v_item;
  insert into vendors (organization_id, name) values (v_org, 'V C') returning id into v_vendor;
  insert into invoices (organization_id, vendor_name, invoice_date, review_status)
    values (v_org, 'V C', '2026-05-01', 'pending') returning id into v_invoice;
  insert into cameras (organization_id, label, connection_type, status)
    values (v_org, 'Cam C', 'rtsp', 'paused') returning id into v_camera;
  insert into locations (organization_id, name)
    values (v_org, 'Building C') returning id into v_location;
  perform set_config('procuremate.camera_assignment_rpc', '1', true);
  with added_room as (insert into rooms (organization_id, location_id, name) values (v_org, v_location, 'Supply room C') returning id)
  update public.cameras set room_id=added_room.id from added_room where cameras.id=v_camera;
  insert into camera_events (organization_id, camera_id, status, triggered_at)
    values (v_org, v_camera, 'needs_review', now()) returning id into v_event;
  insert into inventory_conflicts (organization_id, inventory_item_id, conflict_type, value_a, value_b)
    values (v_org, v_item, 'vision_vs_chat', '{"count":10}'::jsonb, '{"count":7}'::jsonb)
    returning id into v_conflict;
  insert into recommendations
    (organization_id, inventory_item_id, suggested_vendor_id,
     suggested_unit_price, suggested_landed_cost, kind, why, status)
    values (v_org, v_item, v_vendor, 5.0, 6.0, 'exact_match', 'cheaper', 'active')
    returning id into v_rec_active;
  insert into recommendations
    (organization_id, inventory_item_id, suggested_vendor_id,
     suggested_unit_price, suggested_landed_cost, kind, why, status, snoozed_until)
    values (v_org, v_item, v_vendor, 5.0, 6.0, 'exact_match', 'cheaper', 'snoozed', now() + interval '3 days')
    returning id into v_rec_snoozed;
  insert into reorder_threshold_proposals (organization_id, inventory_item_id, suggested_value, basis, status)
    values (v_org, v_item, 5, '{}'::jsonb, 'pending') returning id into v_proposal;

  perform test_set_auth_uid(v_user);
end $$;

-- C1: create_inventory_item with granted=false
do $$ begin set local role postgres;
  update role_capabilities set granted = false where role = 'owner' and capability = 'inventory.create';
end $$;
select throws_ok(
  $f$select create_inventory_item(
    (select id from canonical_items where canonical_name='Test Gloves C'),
    'Should not write', 0, 'manual'::inventory_change_source_t, null
  )$f$,
  'P0001', 'forbidden: capability',
  'create_inventory_item still denies when granted=false'
);
do $$ begin set local role postgres;
  update role_capabilities set granted = true where role = 'owner' and capability = 'inventory.create';
end $$;

-- C2: apply_inventory_change_v2 with granted=false
do $$ begin set local role postgres;
  update role_capabilities set granted = false where role = 'owner' and capability = 'inventory.adjust';
end $$;
select throws_ok(
  $f$select apply_inventory_change_v2(
    (select id from inventory_items where organization_id=(select id from organizations where name='null_safety_c') limit 1),
    1, 'manual'::inventory_change_source_t, '{"kind":"user_stated","ref_id":null}'::jsonb
  )$f$,
  'P0001', 'forbidden: capability',
  'apply_inventory_change_v2 still denies when granted=false'
);

-- C3-C5 share inventory.adjust=false from C2
select throws_ok(
  $f$select update_inventory_metadata(
    (select id from inventory_items where organization_id=(select id from organizations where name='null_safety_c') limit 1),
    'X', null, null, null, null, null
  )$f$,
  'P0001', 'forbidden: capability',
  'update_inventory_metadata still denies when granted=false'
);
select throws_ok(
  $f$select upsert_item_identifier(
    (select id from canonical_items where canonical_name='Test Gloves C'),
    'upc'::identifier_type_t, '999999999999', null, 'test'
  )$f$,
  'P0001', 'forbidden: capability',
  'upsert_item_identifier still denies when granted=false'
);
select throws_ok(
  $f$select bulk_apply_inventory_changes(jsonb_build_array(
    jsonb_build_object(
      'item', (select id from inventory_items where organization_id=(select id from organizations where name='null_safety_c') limit 1),
      'delta', 1, 'source', 'manual',
      'resolution_proof', jsonb_build_object('kind','user_stated','ref_id', null)
    )
  ))$f$,
  'P0001', 'forbidden: capability',
  'bulk_apply_inventory_changes still denies when granted=false'
);
do $$ begin set local role postgres;
  update role_capabilities set granted = true where role = 'owner' and capability = 'inventory.adjust';
end $$;

-- C6: soft_remove_inventory_item
do $$ begin set local role postgres;
  update role_capabilities set granted = false where role = 'owner' and capability = 'inventory.soft_remove';
end $$;
select throws_ok(
  $f$select soft_remove_inventory_item(
    (select id from inventory_items where organization_id=(select id from organizations where name='null_safety_c') limit 1),
    'x'
  )$f$,
  'P0001', 'forbidden: capability',
  'soft_remove_inventory_item still denies when granted=false'
);
do $$ begin set local role postgres;
  update role_capabilities set granted = true where role = 'owner' and capability = 'inventory.soft_remove';
end $$;

-- C7: confirm_invoice_parse
do $$ begin set local role postgres;
  update role_capabilities set granted = false where role = 'owner' and capability = 'invoice.confirm';
end $$;
select throws_ok(
  $f$select confirm_invoice_parse(
    (select id from invoices where organization_id=(select id from organizations where name='null_safety_c') limit 1),
    '[]'::jsonb
  )$f$,
  'P0001', 'forbidden: capability',
  'confirm_invoice_parse still denies when granted=false'
);
do $$ begin set local role postgres;
  update role_capabilities set granted = true where role = 'owner' and capability = 'invoice.confirm';
end $$;

-- C8: accept_vision_detection
do $$ begin set local role postgres;
  update role_capabilities set granted = false where role = 'owner' and capability = 'vision.accept';
end $$;
select throws_ok(
  $f$select accept_vision_detection(
    (select id from camera_events where organization_id=(select id from organizations where name='null_safety_c') limit 1),
    '[]'::jsonb
  )$f$,
  'P0001', 'forbidden: capability',
  'accept_vision_detection still denies when granted=false'
);
do $$ begin set local role postgres;
  update role_capabilities set granted = true where role = 'owner' and capability = 'vision.accept';
end $$;

-- C9: resolve_conflict
do $$ begin set local role postgres;
  update role_capabilities set granted = false where role = 'owner' and capability = 'conflict.resolve';
end $$;
select throws_ok(
  $f$select resolve_conflict(
    (select id from inventory_conflicts where organization_id=(select id from organizations where name='null_safety_c') and resolved_at is null limit 1),
    '{"chosen":"a"}'::jsonb
  )$f$,
  'P0001', 'forbidden: capability',
  'resolve_conflict still denies when granted=false'
);
do $$ begin set local role postgres;
  update role_capabilities set granted = true where role = 'owner' and capability = 'conflict.resolve';
end $$;

-- C10: confirm_reorder_threshold
do $$ begin set local role postgres;
  update role_capabilities set granted = false where role = 'owner' and capability = 'settings.write';
end $$;
select throws_ok(
  $f$select confirm_reorder_threshold(
    (select id from reorder_threshold_proposals where organization_id=(select id from organizations where name='null_safety_c') and status='pending' limit 1),
    7
  )$f$,
  'P0001', 'forbidden: capability',
  'confirm_reorder_threshold still denies when granted=false'
);
do $$ begin set local role postgres;
  update role_capabilities set granted = true where role = 'owner' and capability = 'settings.write';
end $$;

-- C11-C12: accept/dismiss/snooze recommendation (recommendation.act)
do $$ begin set local role postgres;
  update role_capabilities set granted = false where role = 'owner' and capability = 'recommendation.act';
end $$;
select throws_ok(
  $f$select accept_recommendation(
    (select id from recommendations where organization_id=(select id from organizations where name='null_safety_c') and status='active' limit 1),
    null
  )$f$,
  'P0001', 'forbidden: capability',
  'accept_recommendation still denies when granted=false'
);
select throws_ok(
  $f$select unsnooze_recommendation(
    (select id from recommendations where organization_id=(select id from organizations where name='null_safety_c') and status='snoozed' limit 1)
  )$f$,
  'P0001', 'forbidden: capability',
  'unsnooze_recommendation still denies when granted=false'
);
do $$ begin set local role postgres;
  update role_capabilities set granted = true where role = 'owner' and capability = 'recommendation.act';
end $$;

select * from finish();
rollback;
