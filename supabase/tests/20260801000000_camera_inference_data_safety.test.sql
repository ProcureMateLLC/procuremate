\i supabase/tests/setup.sql
begin;
select plan(15);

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
    from test_make_camera_org('camera_inference_data_safety');

  insert into public.locations (id, organization_id, name)
  values (v_location, v_org, 'Safety Test Building');
  insert into public.rooms (id, organization_id, location_id, name)
  values (v_room, v_org, v_location, 'Pantry');
  insert into public.agents (id, organization_id, name, token_hash, status)
  values (v_agent, v_org, 'Safety Helper', 'camera-inference-data-safety', 'offline');
  insert into public.cameras (
    id, organization_id, label, connection_type, status, agent_ref,
    needs_credentials, frame_egress_acknowledged_at, frame_egress_acknowledged_by
  ) values (
    v_camera, v_org, 'Safety Camera', 'rtsp', 'active', v_agent,
    false, now(), v_owner
  );
  update public.cameras set room_id=v_room where id=v_camera;

  insert into public.canonical_items
    (id, canonical_name, alt_names, vertical, category)
  values (v_catalog, 'Paper Towels', array['Towels'], 'other', 'supplies');
  insert into public.inventory_items (
    id, organization_id, canonical_item_id, display_name, room_id,
    quantity_on_hand, removed_at
  ) values (v_item, v_org, v_catalog, 'Paper Towels', v_room, 10, null);

  -- This file tests WHAT EVIDENCE a delta needs, which is orthogonal to whether
  -- the organization opted into automatic writes at all. That second question is
  -- `vision.auto_apply_enabled` (20260811174059), which is off by default and is
  -- covered by its own file. Opt this fixture org in explicitly so the evidence
  -- assertions below still exercise the automatic branch rather than all
  -- collapsing into needs_review for the same uninteresting reason.
  insert into public.org_settings (organization_id, key, value)
  values (v_org, 'vision.auto_apply_enabled', 'true'::jsonb)
  on conflict (organization_id, key) do update set value = excluded.value;

  perform set_config('test.safety.org', v_org::text, true);
  perform set_config('test.safety.owner', v_owner::text, true);
  perform set_config('test.safety.room', v_room::text, true);
  perform set_config('test.safety.camera', v_camera::text, true);
  perform set_config('test.safety.item', v_item::text, true);
end $$;

select ok(
  pg_get_functiondef('camera_attribution.legacy_apply(uuid)'::regprocedure)
    ~* 'machine_corroborated'
  and pg_get_functiondef('camera_attribution.legacy_apply(uuid)'::regprocedure)
    ~* 'event_evidence_verified'
  and pg_get_functiondef('camera_attribution.legacy_apply(uuid)'::regprocedure)
    ~* 'quantity_basis'
  and pg_get_functiondef('camera_attribution.legacy_apply(uuid)'::regprocedure)
    ~* 'c_auto_match constant numeric := 0.95',
  'automatic inference requires machine evidence, canonical units, and an exact catalog match'
);

select ok(
  not has_function_privilege('anon', 'public.apply_inference_result(uuid)', 'EXECUTE')
  and not has_function_privilege(
    'authenticated', 'public.apply_inference_result(uuid)', 'EXECUTE'
  )
  and has_function_privilege('service_role', 'public.apply_inference_result(uuid)', 'EXECUTE'),
  'automatic inference remains service-role only'
);

do $$
declare
  v_user_only uuid := gen_random_uuid();
  v_verified uuid := gen_random_uuid();
  v_low_confidence uuid := gen_random_uuid();
  v_no_evidence uuid := gen_random_uuid();
  v_package_ambiguous uuid := gen_random_uuid();
  v_weak_match uuid := gen_random_uuid();
  v_duplicate uuid := gen_random_uuid();
  v_conflict uuid := gen_random_uuid();
  v_over_remove uuid := gen_random_uuid();
begin
  set local role postgres;
  insert into public.inference_results
    (id, camera_id, organization_id, source_room_id, captured_at, deltas, status)
  values
    (v_user_only, current_setting('test.safety.camera')::uuid,
     current_setting('test.safety.org')::uuid,
     current_setting('test.safety.room')::uuid, now(),
     jsonb_build_array(jsonb_build_object(
       'class_name', 'Paper Towels', 'quantity', 1, 'confidence', 0.99,
       'user_confirmed', true, 'event_evidence_verified', true,
       'quantity_basis', 'base_units'
     )), 'pending'),
    (v_verified, current_setting('test.safety.camera')::uuid,
     current_setting('test.safety.org')::uuid,
     current_setting('test.safety.room')::uuid, now(),
     jsonb_build_array(jsonb_build_object(
       'class_name', 'Paper Towels', 'quantity', 2, 'confidence', 0.99,
       'machine_corroborated', true, 'event_evidence_verified', true,
       'quantity_basis', 'base_units'
     )), 'pending'),
    (v_low_confidence, current_setting('test.safety.camera')::uuid,
     current_setting('test.safety.org')::uuid,
     current_setting('test.safety.room')::uuid, now(),
     jsonb_build_array(jsonb_build_object(
       'class_name', 'Paper Towels', 'quantity', 3, 'confidence', 0.40,
       'machine_corroborated', true, 'event_evidence_verified', true,
       'quantity_basis', 'base_units'
     )), 'pending'),
    (v_no_evidence, current_setting('test.safety.camera')::uuid,
     current_setting('test.safety.org')::uuid,
     current_setting('test.safety.room')::uuid, now(),
     jsonb_build_array(jsonb_build_object(
       'class_name', 'Paper Towels', 'quantity', 4, 'confidence', 0.99,
       'machine_corroborated', true, 'quantity_basis', 'base_units'
     )), 'pending'),
    (v_package_ambiguous, current_setting('test.safety.camera')::uuid,
     current_setting('test.safety.org')::uuid,
     current_setting('test.safety.room')::uuid, now(),
     jsonb_build_array(jsonb_build_object(
       'class_name', 'Paper Towels', 'quantity', 1, 'confidence', 0.99,
       'machine_corroborated', true, 'event_evidence_verified', true,
       'package_type', 'case', 'units_per_package', 24, 'total_units', 24
     )), 'pending'),
    (v_weak_match, current_setting('test.safety.camera')::uuid,
     current_setting('test.safety.org')::uuid,
     current_setting('test.safety.room')::uuid, now(),
     jsonb_build_array(jsonb_build_object(
       'class_name', 'P', 'quantity', 1, 'confidence', 0.99,
       'machine_corroborated', true, 'event_evidence_verified', true,
       'quantity_basis', 'base_units'
     )), 'pending'),
    (v_duplicate, current_setting('test.safety.camera')::uuid,
     current_setting('test.safety.org')::uuid,
     current_setting('test.safety.room')::uuid, now(),
     jsonb_build_array(
       jsonb_build_object(
         'class_name', 'Paper Towels', 'quantity', 2, 'confidence', 0.99,
         'machine_corroborated', true, 'event_evidence_verified', true,
         'quantity_basis', 'base_units'
       ),
       jsonb_build_object(
         'class_name', 'Paper Towels', 'quantity', 3, 'confidence', 0.99,
         'machine_corroborated', true, 'event_evidence_verified', true,
         'quantity_basis', 'base_units'
       )
     ), 'pending'),
    (v_conflict, current_setting('test.safety.camera')::uuid,
     current_setting('test.safety.org')::uuid,
     current_setting('test.safety.room')::uuid, now(),
     jsonb_build_array(
       jsonb_build_object(
         'class_name', 'Paper Towels', 'quantity', 2, 'confidence', 0.99,
         'machine_corroborated', true, 'event_evidence_verified', true,
         'quantity_basis', 'base_units'
       ),
       jsonb_build_object(
         'class_name', 'Paper Towels', 'quantity', -1, 'confidence', 0.99,
         'machine_corroborated', true, 'event_evidence_verified', true,
         'quantity_basis', 'base_units'
       )
     ), 'pending'),
    (v_over_remove, current_setting('test.safety.camera')::uuid,
     current_setting('test.safety.org')::uuid,
     current_setting('test.safety.room')::uuid, now(),
     jsonb_build_array(jsonb_build_object(
       'class_name', 'Paper Towels', 'quantity', -100, 'confidence', 0.99,
       'machine_corroborated', true, 'event_evidence_verified', true,
       'quantity_basis', 'base_units'
     )), 'pending');

  perform set_config('test.safety.user_only', v_user_only::text, true);
  perform set_config('test.safety.verified', v_verified::text, true);
  perform set_config('test.safety.low_confidence', v_low_confidence::text, true);
  perform set_config('test.safety.no_evidence', v_no_evidence::text, true);
  perform set_config('test.safety.package_ambiguous', v_package_ambiguous::text, true);
  perform set_config('test.safety.weak_match', v_weak_match::text, true);
  perform set_config('test.safety.duplicate', v_duplicate::text, true);
  perform set_config('test.safety.conflict', v_conflict::text, true);
  perform set_config('test.safety.over_remove', v_over_remove::text, true);
end $$;

set local role service_role;
select public.apply_inference_result(current_setting('test.safety.user_only')::uuid);
select public.apply_inference_result(current_setting('test.safety.verified')::uuid);
select public.apply_inference_result(current_setting('test.safety.low_confidence')::uuid);
select public.apply_inference_result(current_setting('test.safety.no_evidence')::uuid);
select public.apply_inference_result(current_setting('test.safety.package_ambiguous')::uuid);
select public.apply_inference_result(current_setting('test.safety.weak_match')::uuid);
select public.apply_inference_result(current_setting('test.safety.duplicate')::uuid);
select public.apply_inference_result(current_setting('test.safety.conflict')::uuid);
select public.apply_inference_result(current_setting('test.safety.over_remove')::uuid);
set local role postgres;

select is(
  (select status from public.inference_results
    where id = current_setting('test.safety.user_only')::uuid),
  'needs_review',
  'human user_confirmed cannot impersonate machine corroboration'
);
select is(
  (select status from public.inference_results
    where id = current_setting('test.safety.verified')::uuid),
  'approved',
  'strong high-confidence machine evidence in base units auto-applies'
);
select results_eq(
  format(
    $$select quantity_delta, count(*) over ()::integer
        from public.inventory_changes
       where inference_result_id = %L::uuid$$,
    current_setting('test.safety.verified')
  ),
  $$values (2, 1)$$,
  'verified automatic evidence creates one attributable inventory change'
);
select results_eq(
  format(
    $$select status
        from public.inference_results
       where id in (%L::uuid, %L::uuid, %L::uuid)
       order by id$$,
    current_setting('test.safety.low_confidence'),
    current_setting('test.safety.no_evidence'),
    current_setting('test.safety.package_ambiguous')
  ),
  format(
    $$select status
        from (values
          (%L::uuid, 'needs_review'::text),
          (%L::uuid, 'needs_review'::text),
          (%L::uuid, 'needs_review'::text)
        ) expected(id, status)
       order by id$$,
    current_setting('test.safety.low_confidence'),
    current_setting('test.safety.no_evidence'),
    current_setting('test.safety.package_ambiguous')
  ),
  'low confidence, missing evidence, and ambiguous package units fail closed'
);
select results_eq(
  format(
    $$select status,
             pending_deltas->0 ? 'suggested_inventory_item_id',
             pending_deltas->0 ? 'inventory_item_id'
        from public.inference_results
       where id = %L::uuid$$,
    current_setting('test.safety.weak_match')
  ),
  $$values ('needs_review'::text, true, false)$$,
  'weak item matches remain editable suggestions in the review queue'
);
select results_eq(
  format(
    $$select status,
             (select count(*)::integer
                from public.inventory_changes
               where inference_result_id = ir.id),
             (select coalesce(sum(quantity_delta), 0)::integer
                from public.inventory_changes
               where inference_result_id = ir.id)
        from public.inference_results ir
       where ir.id = %L::uuid$$,
    current_setting('test.safety.duplicate')
  ),
  $$values ('approved'::text, 1, 5)$$,
  'same-sign duplicate item deltas aggregate into one authoritative change'
);
select results_eq(
  format(
    $$select status,
             (select count(*)::integer
                from public.inventory_changes
               where inference_result_id = ir.id)
        from public.inference_results ir
       where ir.id = %L::uuid$$,
    current_setting('test.safety.conflict')
  ),
  $$values ('needs_review'::text, 0)$$,
  'opposing duplicate item deltas route to review without a write'
);
select results_eq(
  format(
    $$select status,
             (select count(*)::integer
                from public.inventory_changes
               where inference_result_id = ir.id)
        from public.inference_results ir
       where ir.id = %L::uuid$$,
    current_setting('test.safety.over_remove')
  ),
  $$values ('needs_review'::text, 0)$$,
  'automatic removal larger than on-hand routes to review'
);

do $$
declare
  v_manual uuid := gen_random_uuid();
  v_manual_over_remove uuid := gen_random_uuid();
  v_manual_items_over_remove uuid := gen_random_uuid();
  v_weak_edit uuid := gen_random_uuid();
begin
  set local role postgres;
  insert into public.inference_results
    (id, camera_id, organization_id, source_room_id, captured_at, deltas,
     pending_deltas, status)
  values
    (v_manual, current_setting('test.safety.camera')::uuid,
     current_setting('test.safety.org')::uuid,
     current_setting('test.safety.room')::uuid, now(), '[]'::jsonb,
     jsonb_build_array(jsonb_build_object(
       'source_index', 0,
       'inventory_item_id', current_setting('test.safety.item'),
       'quantity', 1,
       'user_confirmed', true
     )), 'needs_review'),
    (v_manual_over_remove, current_setting('test.safety.camera')::uuid,
     current_setting('test.safety.org')::uuid,
     current_setting('test.safety.room')::uuid, now(), '[]'::jsonb,
     jsonb_build_array(jsonb_build_object(
       'source_index', 0,
       'inventory_item_id', current_setting('test.safety.item'),
       'quantity', -100,
       'user_confirmed', true
     )), 'needs_review'),
    (v_manual_items_over_remove, current_setting('test.safety.camera')::uuid,
     current_setting('test.safety.org')::uuid,
     current_setting('test.safety.room')::uuid, now(), '[]'::jsonb,
     jsonb_build_array(jsonb_build_object(
       'source_index', 0,
       'inventory_item_id', current_setting('test.safety.item'),
       'quantity', -100,
       'user_confirmed', true
     )), 'needs_review'),
    (v_weak_edit, current_setting('test.safety.camera')::uuid,
     current_setting('test.safety.org')::uuid,
     current_setting('test.safety.room')::uuid, now(), '[]'::jsonb,
     jsonb_build_array(jsonb_build_object(
       'source_index', 0,
       'suggested_inventory_item_id', current_setting('test.safety.item'),
       'quantity', 1,
       'class_name', 'P'
     )), 'needs_review');
  perform set_config('test.safety.manual', v_manual::text, true);
  perform set_config('test.safety.manual_over_remove', v_manual_over_remove::text, true);
  perform set_config(
    'test.safety.manual_items_over_remove',
    v_manual_items_over_remove::text,
    true
  );
  perform set_config('test.safety.weak_edit', v_weak_edit::text, true);
end $$;

select test_set_auth_uid(current_setting('test.safety.owner')::uuid);
-- The whole-result approval was dropped (20261024061000); a reviewer confirms
-- the reading's pending change as proposed through item review.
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
    current_setting('test.safety.manual'),
    current_setting('test.safety.item')
  ),
  'a human reviewer can approve a user-confirmed pending change'
);
select throws_ok(
  format(
    $$select public.approve_inference_result_items(
      %L::uuid,
      jsonb_build_array(jsonb_build_object(
        'source_index', 0,
        'inventory_item_id', %L,
        'quantity', -100
      ))
    )$$,
    current_setting('test.safety.manual_over_remove'),
    current_setting('test.safety.item')
  ),
  'P0001',
  'conflict: removal exceeds quantity on hand',
  'human approval cannot drive camera inventory negative'
);
select throws_ok(
  format(
    $$select public.approve_inference_result_items(
      %L::uuid,
      jsonb_build_array(jsonb_build_object(
        'source_index', 0,
        'inventory_item_id', %L,
        'quantity', -100
      ))
    )$$,
    current_setting('test.safety.manual_items_over_remove'),
    current_setting('test.safety.item')
  ),
  'P0001',
  'conflict: removal exceeds quantity on hand',
  'edited human approval cannot drive camera inventory negative'
);
select results_eq(
  format(
    $$select ir.status, ii.quantity_on_hand
        from public.inference_results ir
        cross join public.inventory_items ii
       where ir.id = %L::uuid
         and ii.id = %L::uuid$$,
    current_setting('test.safety.manual_over_remove'),
    current_setting('test.safety.item')
  ),
  $$values ('needs_review'::text, 18)$$,
  'failed over-removal approval remains reviewable and leaves stock non-negative'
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
    current_setting('test.safety.weak_edit'),
    current_setting('test.safety.item')
  ),
  'a reviewer can replace a weak suggestion with the authoritative room item'
);

select * from finish();
rollback;
