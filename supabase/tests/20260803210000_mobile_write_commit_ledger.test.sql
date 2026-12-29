\i supabase/tests/setup.sql
begin;
select plan(23);

-- Two tenants, two rooms in the first. The fixture has to be able to prove both
-- that a replay is honoured and that a request key cannot reach across a tenant.
do $$
declare
  v_org_a   uuid;
  v_owner_a uuid;
  v_org_b   uuid;
  v_owner_b uuid;
  v_bldg_a  uuid;
  v_room_a1 uuid;
  v_room_a2 uuid;
  v_bldg_b  uuid;
  v_room_b1 uuid;
  v_can_a   uuid;
  v_item_a1 uuid;
  v_can_b   uuid;
  v_item_b1 uuid;
begin
  select org_id, user_id into v_org_a, v_owner_a from test_make_org('write_ledger_a');
  select org_id, user_id into v_org_b, v_owner_b from test_make_org('write_ledger_b');

  insert into public.locations (organization_id, name)
    values (v_org_a, 'North shelter') returning id into v_bldg_a;
  insert into public.rooms (organization_id, location_id, name)
    values (v_org_a, v_bldg_a, 'Main stockroom') returning id into v_room_a1;
  insert into public.rooms (organization_id, location_id, name)
    values (v_org_a, v_bldg_a, 'Closet') returning id into v_room_a2;

  insert into public.locations (organization_id, name)
    values (v_org_b, 'Other shelter') returning id into v_bldg_b;
  insert into public.rooms (organization_id, location_id, name)
    values (v_org_b, v_bldg_b, 'Their stockroom') returning id into v_room_b1;

  -- A transfer needs a canonical id: that is the product key apply_transfer
  -- merges on, and it refuses to move a row without one. canonical_items is a
  -- shared dictionary rather than tenant data, so it carries no organization_id.
  insert into public.canonical_items (canonical_name, vertical, category)
    values ('Nitrile gloves', 'other', 'supplies') returning id into v_can_a;
  insert into public.inventory_items
    (organization_id, room_id, canonical_item_id, display_name, quantity_on_hand)
    values (v_org_a, v_room_a1, v_can_a, 'Nitrile gloves', 10)
    returning id into v_item_a1;

  insert into public.canonical_items (canonical_name, vertical, category)
    values ('Their gloves', 'other', 'supplies') returning id into v_can_b;
  insert into public.inventory_items
    (organization_id, room_id, canonical_item_id, display_name, quantity_on_hand)
    values (v_org_b, v_room_b1, v_can_b, 'Their gloves', 99)
    returning id into v_item_b1;

  perform set_config('test.wl.org_a', v_org_a::text, true);
  perform set_config('test.wl.owner_a', v_owner_a::text, true);
  perform set_config('test.wl.owner_b', v_owner_b::text, true);
  perform set_config('test.wl.room_a1', v_room_a1::text, true);
  perform set_config('test.wl.room_a2', v_room_a2::text, true);
  perform set_config('test.wl.room_b1', v_room_b1::text, true);
  perform set_config('test.wl.item_a1', v_item_a1::text, true);
  perform set_config('test.wl.item_b1', v_item_b1::text, true);
end $$;

-- ---------------------------------------------------------------------------
-- Shape of the contract.
-- ---------------------------------------------------------------------------
select has_table('public', 'mobile_write_commits', 'ledger table exists');
select has_function(
  'public', 'apply_transfer_idempotent',
  array['uuid', 'uuid', 'integer', 'text', 'transfer_source_t', 'numeric', 'text'],
  'idempotent transfer entrypoint exists'
);
select ok(
  (select relrowsecurity from pg_class where oid = 'public.mobile_write_commits'::regclass),
  'ledger has RLS enabled'
);
-- The helpers ARE reachable by a tenant token, because the receiving check-in
-- drives them from application code. What keeps that safe is their own scoping,
-- not a missing grant — so assert the grant exists deliberately rather than by
-- accident, and assert anon still cannot reach them.
select ok(
  has_function_privilege('authenticated', 'public.mobile_write_claim(text, text)', 'execute'),
  'the claim helper is reachable by a tenant token'
);
select ok(
  not has_function_privilege('anon', 'public.mobile_write_claim(text, text)', 'execute'),
  'the claim helper is NOT reachable anonymously'
);
select ok(
  not has_function_privilege('anon', 'public.mobile_write_complete(uuid, jsonb)', 'execute'),
  'the complete helper is NOT reachable anonymously'
);
select ok(
  has_function_privilege('authenticated', 'public.apply_transfer_idempotent(uuid, uuid, integer, text, transfer_source_t, numeric, text)', 'execute'),
  'the idempotent transfer is reachable by a tenant token'
);

-- ---------------------------------------------------------------------------
-- The first commit moves stock.
-- ---------------------------------------------------------------------------
select test_set_auth_uid(current_setting('test.wl.owner_a')::uuid);

select lives_ok(
  $$ select public.apply_transfer_idempotent(
       current_setting('test.wl.item_a1')::uuid,
       current_setting('test.wl.room_a2')::uuid,
       4,
       'req-transfer-1'
     ) $$,
  'first commit succeeds'
);

select is(
  (select quantity_on_hand from public.inventory_items
    where id = current_setting('test.wl.item_a1')::uuid),
  6,
  'source room dropped by the moved quantity'
);

select is(
  (select quantity_on_hand from public.inventory_items
    where organization_id = current_setting('test.wl.org_a')::uuid
      and room_id = current_setting('test.wl.room_a2')::uuid
      and removed_at is null),
  4,
  'destination room received the moved quantity'
);

select is(
  (select count(*)::integer from public.transfers
    where organization_id = current_setting('test.wl.org_a')::uuid),
  1,
  'exactly one transfer was recorded'
);

-- ---------------------------------------------------------------------------
-- The replay. This is the defect the ledger exists to prevent: before it, a
-- retried transfer moved the stock a second time.
-- ---------------------------------------------------------------------------
select lives_ok(
  $$ select public.apply_transfer_idempotent(
       current_setting('test.wl.item_a1')::uuid,
       current_setting('test.wl.room_a2')::uuid,
       4,
       'req-transfer-1'
     ) $$,
  'replaying the same request key succeeds rather than erroring'
);

select is(
  (select (public.apply_transfer_idempotent(
       current_setting('test.wl.item_a1')::uuid,
       current_setting('test.wl.room_a2')::uuid,
       4,
       'req-transfer-1'
     ) ->> 'replayed')::boolean),
  true,
  'the replay is reported as a replay'
);

select is(
  (select quantity_on_hand from public.inventory_items
    where id = current_setting('test.wl.item_a1')::uuid),
  6,
  'a replay does NOT move stock a second time'
);

select is(
  (select count(*)::integer from public.transfers
    where organization_id = current_setting('test.wl.org_a')::uuid),
  1,
  'a replay does NOT record a second transfer'
);

select is(
  (select public.apply_transfer_idempotent(
       current_setting('test.wl.item_a1')::uuid,
       current_setting('test.wl.room_a2')::uuid,
       4,
       'req-transfer-1'
     ) ->> 'transfer_id'),
  (select id::text from public.transfers
    where organization_id = current_setting('test.wl.org_a')::uuid),
  'the replay hands back the original receipt'
);

-- A different key is a different intent and must move again.
select lives_ok(
  $$ select public.apply_transfer_idempotent(
       current_setting('test.wl.item_a1')::uuid,
       current_setting('test.wl.room_a2')::uuid,
       2,
       'req-transfer-2'
     ) $$,
  'a fresh request key moves again'
);

select is(
  (select quantity_on_hand from public.inventory_items
    where id = current_setting('test.wl.item_a1')::uuid),
  4,
  'the fresh key applied its own move'
);

-- ---------------------------------------------------------------------------
-- Tenancy. The request key is scoped per organization, so tenant B reusing
-- tenant A's key is a fresh command against B's own stock, never a replay that
-- leaks A's receipt.
-- ---------------------------------------------------------------------------
select test_set_auth_uid(current_setting('test.wl.owner_b')::uuid);

select is(
  (select count(*)::integer from public.mobile_write_commits),
  0,
  'tenant B cannot read tenant A ledger rows'
);

-- ---------------------------------------------------------------------------
-- The helpers are callable with a tenant token, so the interesting question is
-- what a colleague inside the SAME organization can do with someone else's
-- in-flight claim. Answer: nothing.
-- ---------------------------------------------------------------------------
-- Back to the owning role: `test_set_auth_uid` left us as `authenticated`, which
-- cannot write fixture rows.
set local role postgres;

do $$
declare
  v_org_a  uuid := current_setting('test.wl.org_a')::uuid;
  v_second uuid := gen_random_uuid();
begin
  insert into auth.users
    (id, email, created_at, updated_at, raw_app_meta_data, raw_user_meta_data,
     is_super_admin, encrypted_password)
    values (v_second, 'second_a@example.test', now(), now(), '{}'::jsonb, '{}'::jsonb, false, '');
  insert into public.users (id, organization_id, email, name, role)
    values (v_second, v_org_a, 'second_a@example.test', 'Second', 'owner');
  perform set_config('test.wl.second_a', v_second::text, true);
end $$;

select test_set_auth_uid(current_setting('test.wl.owner_a')::uuid);
select lives_ok(
  $$ select public.mobile_write_claim('receiving_check_in', 'req-checkin-1') $$,
  'a check-in claim can be taken with a tenant token'
);

select test_set_auth_uid(current_setting('test.wl.second_a')::uuid);
select throws_ok(
  $$ select public.mobile_write_complete(
       (select id from public.mobile_write_commits
         where command = 'receiving_check_in' and request_id = 'req-checkin-1'),
       '{"lines_applied": 999}'::jsonb
     ) $$,
  'not found: write claim',
  'a colleague cannot complete someone else''s in-flight claim'
);

-- And the claimant cannot overwrite a receipt once it exists.
select test_set_auth_uid(current_setting('test.wl.owner_a')::uuid);
select lives_ok(
  $$ select public.mobile_write_complete(
       (select id from public.mobile_write_commits
         where command = 'receiving_check_in' and request_id = 'req-checkin-1'),
       '{"lines_applied": 2}'::jsonb
     ) $$,
  'the claimant completes their own claim'
);
select throws_ok(
  $$ select public.mobile_write_complete(
       (select id from public.mobile_write_commits
         where command = 'receiving_check_in' and request_id = 'req-checkin-1'),
       '{"lines_applied": 999}'::jsonb
     ) $$,
  'not found: write claim',
  'a completed receipt cannot be overwritten'
);

rollback;
