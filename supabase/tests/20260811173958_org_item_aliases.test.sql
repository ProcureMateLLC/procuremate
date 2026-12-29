-- org_item_aliases: human review teaches the matcher, without leaking across tenants.
--
-- The scenario is the one that made camera review feel pointless: the workflow
-- reports vendor wording ("Poland Spring Water 16.9oz"), the org stocks it as
-- "Bottled Water", nothing matches, a person resolves it by hand — and the next
-- event asks them the identical question again.

\i supabase/tests/setup.sql
begin;
select plan(9);

do $$
declare
  v_org uuid;
  v_owner uuid;
  v_other_org uuid;
  v_other_owner uuid;
  v_location uuid := gen_random_uuid();
  v_room uuid := gen_random_uuid();
  v_agent uuid := gen_random_uuid();
  v_camera uuid := gen_random_uuid();
  v_catalog uuid := gen_random_uuid();
  v_item uuid := gen_random_uuid();
  v_rival_catalog uuid := gen_random_uuid();
  v_result uuid := gen_random_uuid();
begin
  set local role postgres;
  perform set_config('request.jwt.claim.role', 'service_role', true);
  select org_id, user_id into v_org, v_owner from test_make_camera_org('alias_learner');
  select org_id, user_id into v_other_org, v_other_owner from test_make_camera_org('alias_neighbour');

  insert into public.locations (id, organization_id, name)
  values (v_location, v_org, 'Alias Test Building');
  insert into public.rooms (id, organization_id, location_id, name)
  values (v_room, v_org, v_location, 'Pantry');
  insert into public.agents (id, organization_id, name, token_hash, status)
  values (v_agent, v_org, 'Alias Helper', 'org-item-aliases', 'offline');
  insert into public.cameras (
    id, organization_id, label, connection_type, status, agent_ref,
    needs_credentials, frame_egress_acknowledged_at, frame_egress_acknowledged_by
  ) values (
    v_camera, v_org, 'Alias Camera', 'rtsp', 'active', v_agent, false, now(), v_owner
  );
  update public.cameras set room_id=v_room where id=v_camera;

  -- The org's own wording, deliberately nothing like what a vision workflow says.
  insert into public.canonical_items (id, canonical_name, alt_names, vertical, category)
  values (v_catalog, 'Bottled Water', array[]::text[], 'nursing_home', 'supplies');
  insert into public.canonical_items (id, canonical_name, alt_names, vertical, category)
  values (v_rival_catalog, 'Sparkling Water', array[]::text[], 'nursing_home', 'supplies');
  insert into public.inventory_items (
    id, organization_id, canonical_item_id, display_name, room_id,
    quantity_on_hand, removed_at
  ) values (v_item, v_org, v_catalog, 'Bottled Water', v_room, 10, null);

  insert into public.inference_results
    (id, camera_id, organization_id, source_room_id, captured_at, deltas, status)
  values (
    v_result, v_camera, v_org, v_room, now(),
    jsonb_build_array(jsonb_build_object(
      'class_name', 'Poland Spring Water 16.9oz', 'quantity', 4, 'confidence', 0.99,
      'machine_corroborated', true, 'event_evidence_verified', true,
      'quantity_basis', 'base_units'
    )), 'pending'
  );

  perform set_config('test.alias.org', v_org::text, true);
  perform set_config('test.alias.owner', v_owner::text, true);
  perform set_config('test.alias.other_org', v_other_org::text, true);
  perform set_config('test.alias.room', v_room::text, true);
  perform set_config('test.alias.item', v_item::text, true);
  perform set_config('test.alias.catalog', v_catalog::text, true);
  perform set_config('test.alias.rival_catalog', v_rival_catalog::text, true);
  perform set_config('test.alias.result', v_result::text, true);
end $$;

-- ---------------------------------------------------------------------------
-- Before: vendor wording matches nothing, so the detection needs a human.
-- ---------------------------------------------------------------------------

select is(
  (select score from public.match_inventory_item(
     current_setting('test.alias.org')::uuid,
     current_setting('test.alias.room')::uuid,
     'Poland Spring Water 16.9oz')),
  0::numeric,
  'vendor wording scores nothing against the org catalog to begin with'
);

set local role service_role;
select public.apply_inference_result(current_setting('test.alias.result')::uuid);
set local role postgres;

select is(
  (select status from public.inference_results
    where id = current_setting('test.alias.result')::uuid),
  'needs_review',
  'an unmatched detection routes to review'
);

-- ---------------------------------------------------------------------------
-- The reviewer resolves it by hand. That answer is the lesson.
-- ---------------------------------------------------------------------------

do $$
begin
  set local role postgres;
  perform test_set_auth_uid(current_setting('test.alias.owner')::uuid);
  perform public.approve_inference_result_items(
    current_setting('test.alias.result')::uuid,
    jsonb_build_array(jsonb_build_object(
      'source_index', 0,
      'inventory_item_id', current_setting('test.alias.item'),
      'quantity', 4
    ))
  );
end $$;

do $$ begin set local role postgres; end $$;

select is(
  (select count(*)::integer from public.org_item_aliases
    where organization_id = current_setting('test.alias.org')::uuid
      and lower(alias) = 'poland spring water 16.9oz'
      and canonical_item_id = current_setting('test.alias.catalog')::uuid
      and source = 'camera_review'),
  1,
  'approving an unmatched detection records what the reviewer taught'
);

select is(
  (select created_by from public.org_item_aliases
    where organization_id = current_setting('test.alias.org')::uuid
      and lower(alias) = 'poland spring water 16.9oz'),
  current_setting('test.alias.owner')::uuid,
  'the lesson is attributed to the person who gave it'
);

-- ---------------------------------------------------------------------------
-- After: the same wording now resolves strongly enough to be automatable.
-- ---------------------------------------------------------------------------

select results_eq(
  format(
    $$select item_id, score, ambiguous
        from public.match_inventory_item(%L::uuid, %L::uuid, 'Poland Spring Water 16.9oz')$$,
    current_setting('test.alias.org'), current_setting('test.alias.room')
  ),
  format(
    $$values (%L::uuid, 0.95::numeric, false)$$,
    current_setting('test.alias.item')
  ),
  'the learned alias resolves to the right item at the automatic-write tier'
);

select is(
  (select score from public.match_inventory_item(
     current_setting('test.alias.org')::uuid,
     current_setting('test.alias.room')::uuid,
     'POLAND SPRING WATER 16.9OZ')),
  0.95::numeric,
  'the lesson is case-insensitive, matching how the matcher folds names'
);

-- ---------------------------------------------------------------------------
-- Tenant isolation: one customer's vocabulary never reaches another's matching.
-- This is the whole reason the aliases are not appended to canonical_items.
-- ---------------------------------------------------------------------------

do $$
declare
  v_other_location uuid := gen_random_uuid();
  v_other_room uuid := gen_random_uuid();
  v_other_item uuid := gen_random_uuid();
begin
  set local role postgres;
  perform set_config('request.jwt.claim.role', 'service_role', true);
  insert into public.locations (id, organization_id, name)
  values (v_other_location, current_setting('test.alias.other_org')::uuid, 'Neighbour Building');
  insert into public.rooms (id, organization_id, location_id, name)
  values (v_other_room, current_setting('test.alias.other_org')::uuid, v_other_location, 'Pantry');
  insert into public.inventory_items (
    id, organization_id, canonical_item_id, display_name, room_id,
    quantity_on_hand, removed_at
  ) values (
    v_other_item, current_setting('test.alias.other_org')::uuid,
    current_setting('test.alias.catalog')::uuid, 'Bottled Water', v_other_room, 5, null
  );
  perform set_config('test.alias.other_room', v_other_room::text, true);
end $$;

select is(
  (select score from public.match_inventory_item(
     current_setting('test.alias.other_org')::uuid,
     current_setting('test.alias.other_room')::uuid,
     'Poland Spring Water 16.9oz')),
  0::numeric,
  'a neighbouring organization is unaffected by the lesson'
);

-- ---------------------------------------------------------------------------
-- First teaching wins: a later, conflicting answer does not silently repoint
-- future automatic writes at a different product.
-- ---------------------------------------------------------------------------

do $$
begin
  set local role postgres;
  begin
    insert into public.org_item_aliases
      (organization_id, canonical_item_id, alias, source)
    values (
      current_setting('test.alias.org')::uuid,
      current_setting('test.alias.rival_catalog')::uuid,
      'poland spring water 16.9oz', 'manual'
    );
  exception when unique_violation then
    null;  -- expected: the unique index is the guard being asserted below
  end;
end $$;

select is(
  (select canonical_item_id from public.org_item_aliases
    where organization_id = current_setting('test.alias.org')::uuid
      and lower(alias) = 'poland spring water 16.9oz'),
  current_setting('test.alias.catalog')::uuid,
  'a conflicting later alias cannot repoint the wording at another product'
);

-- ---------------------------------------------------------------------------
-- Members can see what has been learned; nobody can write it directly.
-- ---------------------------------------------------------------------------

select ok(
  has_table_privilege('authenticated', 'public.org_item_aliases', 'SELECT')
  and not has_table_privilege('authenticated', 'public.org_item_aliases', 'INSERT')
  and not has_table_privilege('authenticated', 'public.org_item_aliases', 'UPDATE')
  and not has_table_privilege('authenticated', 'public.org_item_aliases', 'DELETE')
  and not has_table_privilege('anon', 'public.org_item_aliases', 'SELECT'),
  'aliases are readable by members and writable only through the review RPC'
);

rollback;
