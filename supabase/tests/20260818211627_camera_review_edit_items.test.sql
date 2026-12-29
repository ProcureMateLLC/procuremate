\i supabase/tests/setup.sql
begin;
select plan(8);

do $$
declare
  v_org uuid;
  v_owner uuid;
  v_location uuid := gen_random_uuid();
  v_room uuid := gen_random_uuid();
  v_other_room uuid := gen_random_uuid();
  v_agent uuid := gen_random_uuid();
  v_camera uuid := gen_random_uuid();
  v_water_catalog uuid := gen_random_uuid();
  v_masks_catalog uuid := gen_random_uuid();
  v_water uuid := gen_random_uuid();
  v_masks uuid := gen_random_uuid();
  v_other_room_item uuid := gen_random_uuid();
  v_omit_result uuid := gen_random_uuid();
  v_add_result uuid := gen_random_uuid();
  v_scope_result uuid := gen_random_uuid();
  v_duplicate_result uuid := gen_random_uuid();
  v_alias_result uuid := gen_random_uuid();
begin
  set local role postgres;
  perform set_config('request.jwt.claim.role', 'service_role', true);
  select org_id, user_id
    into v_org, v_owner
    from test_make_camera_org('camera_review_edit_items');

  insert into public.locations (id, organization_id, name)
  values (v_location, v_org, 'Review Test Building');
  insert into public.rooms (id, organization_id, location_id, name)
  values
    (v_room, v_org, v_location, 'Supply Room'),
    (v_other_room, v_org, v_location, 'Other Room');
  insert into public.agents (id, organization_id, name, token_hash, status)
  values (v_agent, v_org, 'Review Helper', 'camera-review-edit-items', 'offline');
  insert into public.cameras (
    id, organization_id, label, connection_type, status, agent_ref,
    needs_credentials, frame_egress_acknowledged_at, frame_egress_acknowledged_by
  ) values (
    v_camera, v_org, 'Review Camera', 'rtsp', 'active', v_agent,
    false, now(), v_owner
  );
  update public.cameras set room_id=v_room where id=v_camera;

  insert into public.canonical_items (id, canonical_name, alt_names, vertical, category)
  values
    (v_water_catalog, 'Water', array[]::text[], 'nursing_home', 'supplies'),
    (v_masks_catalog, 'Masks', array[]::text[], 'nursing_home', 'supplies');
  insert into public.inventory_items (
    id, organization_id, canonical_item_id, display_name, room_id,
    quantity_on_hand, removed_at
  ) values
    (v_water, v_org, v_water_catalog, 'Water', v_room, 10, null),
    (v_masks, v_org, v_masks_catalog, 'Masks', v_room, 5, null),
    (v_other_room_item, v_org, v_masks_catalog, 'Other Masks', v_other_room, 7, null);

  insert into public.inference_results (
    id, camera_id, organization_id, source_room_id, captured_at, deltas,
    pending_deltas, status
  ) values
    (
      v_omit_result, v_camera, v_org, v_room, now(), '[]'::jsonb,
      jsonb_build_array(
        jsonb_build_object('source_index', 0, 'inventory_item_id', v_water, 'quantity', 1),
        jsonb_build_object('source_index', 1, 'inventory_item_id', v_masks, 'quantity', -1)
      ),
      'needs_review'
    ),
    (
      v_add_result, v_camera, v_org, v_room, now(), '[]'::jsonb,
      jsonb_build_array(
        jsonb_build_object('source_index', 0, 'inventory_item_id', v_water, 'quantity', 1)
      ),
      'needs_review'
    ),
    (
      v_scope_result, v_camera, v_org, v_room, now(), '[]'::jsonb,
      jsonb_build_array(
        jsonb_build_object('source_index', 0, 'inventory_item_id', v_water, 'quantity', 1)
      ),
      'needs_review'
    ),
    (
      v_duplicate_result, v_camera, v_org, v_room, now(), '[]'::jsonb,
      jsonb_build_array(
        jsonb_build_object('source_index', 0, 'inventory_item_id', v_water, 'quantity', 1)
      ),
      'needs_review'
    ),
    (
      v_alias_result, v_camera, v_org, v_room, now(), '[]'::jsonb,
      jsonb_build_array(
        jsonb_build_object(
          'source_index', 0,
          'inventory_item_id', null,
          'class_name', 'Spring Water',
          'quantity', 1
        )
      ),
      'needs_review'
    );

  perform set_config('test.review.owner', v_owner::text, true);
  perform set_config('test.review.water', v_water::text, true);
  perform set_config('test.review.masks', v_masks::text, true);
  perform set_config('test.review.other_item', v_other_room_item::text, true);
  perform set_config('test.review.omit_result', v_omit_result::text, true);
  perform set_config('test.review.add_result', v_add_result::text, true);
  perform set_config('test.review.scope_result', v_scope_result::text, true);
  perform set_config('test.review.duplicate_result', v_duplicate_result::text, true);
  perform set_config('test.review.alias_result', v_alias_result::text, true);
  perform set_config('test.review.water_catalog', v_water_catalog::text, true);
end $$;

select test_set_auth_uid(current_setting('test.review.owner')::uuid);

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
    current_setting('test.review.omit_result'),
    current_setting('test.review.water')
  ),
  'a reviewer can omit a hallucinated detected item'
);

select results_eq(
  format(
    $$select
        (select quantity_on_hand from public.inventory_items where id = %L::uuid),
        (select quantity_on_hand from public.inventory_items where id = %L::uuid),
        (select status from public.inference_results where id = %L::uuid)$$,
    current_setting('test.review.water'),
    current_setting('test.review.masks'),
    current_setting('test.review.omit_result')
  ),
  $$values (12, 5, 'approved'::text)$$,
  'only the reviewer-confirmed detected item changes inventory'
);

select lives_ok(
  format(
    $$select public.approve_inference_result_items(
      %L::uuid,
      jsonb_build_array(
        jsonb_build_object(
          'source_index', 0,
          'inventory_item_id', %L,
          'quantity', 1
        ),
        jsonb_build_object(
          'source_index', null,
          'inventory_item_id', %L,
          'quantity', -2
        )
      )
    )$$,
    current_setting('test.review.add_result'),
    current_setting('test.review.water'),
    current_setting('test.review.masks')
  ),
  'a reviewer can add an inventory change the camera missed'
);

select results_eq(
  format(
    $$select
        (select quantity_on_hand from public.inventory_items where id = %L::uuid),
        (select quantity_on_hand from public.inventory_items where id = %L::uuid),
        (select count(*)::integer from public.inventory_changes where inference_result_id = %L::uuid)$$,
    current_setting('test.review.water'),
    current_setting('test.review.masks'),
    current_setting('test.review.add_result')
  ),
  $$values (13, 3, 2)$$,
  'camera and reviewer-added changes commit atomically with attribution'
);

select throws_ok(
  format(
    $$select public.approve_inference_result_items(
      %L::uuid,
      jsonb_build_array(jsonb_build_object(
        'source_index', null,
        'inventory_item_id', %L,
        'quantity', 1
      ))
    )$$,
    current_setting('test.review.scope_result'),
    current_setting('test.review.other_item')
  ),
  'P0001',
  'forbidden: inventory item not in source room',
  'a reviewer cannot add an item from another room'
);

select throws_ok(
  format(
    $$select public.approve_inference_result_items(
      %L::uuid,
      jsonb_build_array(
        jsonb_build_object('source_index', 0, 'inventory_item_id', %L, 'quantity', 1),
        jsonb_build_object('source_index', 0, 'inventory_item_id', %L, 'quantity', 1)
      )
    )$$,
    current_setting('test.review.duplicate_result'),
    current_setting('test.review.water'),
    current_setting('test.review.water')
  ),
  'P0001',
  'invalid: each detected item may be edited at most once',
  'one camera detection cannot be submitted twice'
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
    current_setting('test.review.alias_result'),
    current_setting('test.review.water')
  ),
  'matching an unresolved retained detection still succeeds'
);

select results_eq(
  format(
    $$select canonical_item_id, alias, source
        from public.org_item_aliases
       where canonical_item_id = %L::uuid and alias = 'Spring Water'$$,
    current_setting('test.review.water_catalog')
  ),
  format(
    $$values (%L::uuid, 'Spring Water'::text, 'camera_review'::text)$$,
    current_setting('test.review.water_catalog')
  ),
  'retained camera corrections still teach the organization item alias'
);

select * from finish();
rollback;
