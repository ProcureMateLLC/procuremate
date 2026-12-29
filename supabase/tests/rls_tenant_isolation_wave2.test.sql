-- Tenant-isolation wave 2 (PM-356). `rls_tenant_isolation.test.sql` proves deep
-- row-level denial against ONE table (vendors); the structural sweep proves
-- every org-scoped table HAS non-permissive policies. Neither proves the
-- policies' LOGIC on the tables where a scoping bug costs the most, so this
-- file extends the deep proof to:
--
--   inventory_items  — the counts themselves
--   transfers        — the movement/accountability trail
--   stock_requests   — the hub↔satellite loop
--   chat_memories    — per-USER isolation inside one org (unique invariant:
--                      a coworker must not read your assistant notes)
--
-- Direct-write denials assert exactly that — denial (42501). Several of these
-- tables are RPC-only writers by design, so an own-org direct INSERT may also
-- be denied; these tests never claim otherwise.
--
-- Deliberately not covered here: recommendations/invoices (deny-direct-write
-- surfaces exercised by their own RPC suites) and the QR guest grant (an
-- HMAC-cookie boundary enforced in the app layer, covered by route unit tests
-- and the qa/guest-qr.spec.ts E2E).
\i supabase/tests/setup.sql
begin;
select plan(15);

-- ── Seed (as postgres, RLS bypassed): two orgs, rooms, items, transfers,
--    requests; a second (staff) user in acme; assistant memories for three
--    distinct people. GUC-stash everything the authenticated phase needs.
do $$
declare
  v_acme uuid; v_acme_owner uuid; v_beta uuid; v_beta_owner uuid;
  v_acme_staff uuid;
  v_acme_loc uuid; v_beta_loc uuid; v_acme_room uuid; v_beta_room uuid;
  v_can uuid;
begin
  select org_id, user_id into v_acme, v_acme_owner from test_make_org('w2_acme');
  select org_id, user_id into v_beta, v_beta_owner from test_make_org('w2_beta');

  -- Second acme member (staff) — the same-org actor for the memory tests.
  v_acme_staff := gen_random_uuid();
  insert into auth.users
    (id, email, created_at, updated_at, raw_app_meta_data, raw_user_meta_data, is_super_admin, encrypted_password)
    values (v_acme_staff, 'w2_acme_staff@example.test', now(), now(), '{}'::jsonb, '{}'::jsonb, false, '');
  insert into users (id, organization_id, email, name, role)
    values (v_acme_staff, v_acme, 'w2_acme_staff@example.test', 'W2 Staff', 'staff');

  insert into locations (organization_id, name) values (v_acme, 'W2A Bldg') returning id into v_acme_loc;
  insert into locations (organization_id, name) values (v_beta, 'W2B Bldg') returning id into v_beta_loc;
  insert into rooms (organization_id, location_id, name) values (v_acme, v_acme_loc, 'W2A Room') returning id into v_acme_room;
  insert into rooms (organization_id, location_id, name) values (v_beta, v_beta_loc, 'W2B Room') returning id into v_beta_room;
  insert into canonical_items (canonical_name, vertical, category)
    values ('W2 Widget', 'other', 'consumable') returning id into v_can;

  insert into inventory_items (organization_id, canonical_item_id, display_name, room_id, quantity_on_hand)
    values (v_acme, v_can, 'W2 Acme Item', v_acme_room, 5);
  insert into inventory_items (organization_id, canonical_item_id, display_name, room_id, quantity_on_hand)
    values (v_beta, v_can, 'W2 Beta Item', v_beta_room, 5);

  insert into transfers (organization_id, canonical_item_id, display_name, quantity, from_room_id, to_room_id, source)
    values (v_beta, v_can, 'W2 Beta Move', 2, v_beta_room, v_beta_room, 'manual');

  insert into stock_requests (organization_id, room_id, canonical_item_id, display_name, quantity, requested_by_name)
    values (v_acme, v_acme_room, v_can, 'W2 Acme Ask', 3, 'W2 Guest');
  insert into stock_requests (organization_id, room_id, canonical_item_id, display_name, quantity, requested_by_name)
    values (v_beta, v_beta_room, v_can, 'W2 Beta Ask', 3, 'W2 Guest');

  insert into chat_memories (organization_id, user_id, content)
    values (v_acme, v_acme_owner, 'w2 acme owner memory'),
           (v_acme, v_acme_staff, 'w2 acme staff memory'),
           (v_beta, v_beta_owner, 'w2 beta owner memory');

  perform set_config('test.w2_beta_org', v_beta::text, false);
  perform set_config('test.w2_beta_room', v_beta_room::text, false);
  perform set_config('test.w2_can', v_can::text, false);
  perform set_config('test.w2_acme_owner', v_acme_owner::text, false);
  perform set_config('test.w2_acme_staff', v_acme_staff::text, false);
end $$;

-- ── Authenticated as the acme OWNER.
select test_set_auth_uid(current_setting('test.w2_acme_owner')::uuid);

-- inventory_items
select is(
  (select count(*)::int from inventory_items where display_name = 'W2 Beta Item'),
  0, 'inventory_items: another org''s rows are invisible');
select is(
  (select count(*)::int from inventory_items where display_name = 'W2 Acme Item'),
  1, 'inventory_items: own-org rows stay visible');
select throws_ok(
  $$insert into inventory_items (organization_id, canonical_item_id, display_name, quantity_on_hand)
    values (current_setting('test.w2_beta_org')::uuid, current_setting('test.w2_can')::uuid, 'W2 Sneak Item', 1)$$,
  '42501', null,
  'inventory_items: direct INSERT scoped to another org is denied');

-- transfers
select is(
  (select count(*)::int from transfers where display_name = 'W2 Beta Move'),
  0, 'transfers: another org''s movement trail is invisible');
select throws_ok(
  $$insert into transfers (organization_id, canonical_item_id, display_name, quantity, source)
    values (current_setting('test.w2_beta_org')::uuid, current_setting('test.w2_can')::uuid, 'W2 Sneak Move', 1, 'manual')$$,
  '42501', null,
  'transfers: direct INSERT scoped to another org is denied');

-- stock_requests
select is(
  (select count(*)::int from stock_requests where display_name = 'W2 Acme Ask'),
  1, 'stock_requests: own-org asks are visible to members');
select is(
  (select count(*)::int from stock_requests where display_name = 'W2 Beta Ask'),
  0, 'stock_requests: another org''s asks are invisible');
select throws_ok(
  $$insert into stock_requests (organization_id, room_id, canonical_item_id, display_name, quantity)
    values (current_setting('test.w2_beta_org')::uuid, current_setting('test.w2_beta_room')::uuid,
            current_setting('test.w2_can')::uuid, 'W2 Sneak Ask', 1)$$,
  '42501', null,
  'stock_requests: direct INSERT scoped to another org is denied');

-- chat_memories, as the OWNER: own yes; same-org coworker NO; other org NO.
select is(
  (select count(*)::int from chat_memories where content = 'w2 acme owner memory'),
  1, 'chat_memories: own notes are visible');
select is(
  (select count(*)::int from chat_memories where content = 'w2 acme staff memory'),
  0, 'chat_memories: a SAME-ORG coworker''s notes are invisible');
select is(
  (select count(*)::int from chat_memories where content = 'w2 beta owner memory'),
  0, 'chat_memories: another org''s notes are invisible');
select throws_ok(
  $$insert into chat_memories (organization_id, user_id, content)
    select organization_id, current_setting('test.w2_acme_staff')::uuid, 'planted'
    from users where id = current_setting('test.w2_acme_staff')::uuid$$,
  '42501', null,
  'chat_memories: INSERT impersonating a same-org coworker is denied');
select throws_ok(
  $$insert into chat_memories (organization_id, user_id, content)
    values (current_setting('test.w2_beta_org')::uuid, current_setting('test.w2_acme_owner')::uuid, 'planted')$$,
  '42501', null,
  'chat_memories: INSERT scoped to another org is denied');

-- ── Switch to the acme STAFF user: mirror-image visibility.
select test_set_auth_uid(current_setting('test.w2_acme_staff')::uuid);
select is(
  (select count(*)::int from chat_memories where content = 'w2 acme staff memory'),
  1, 'chat_memories: staff sees their own notes');
select is(
  (select count(*)::int from chat_memories where content = 'w2 acme owner memory'),
  0, 'chat_memories: staff cannot read the owner''s notes');

select * from finish();
rollback;
