-- The stock writer is closed to signed-in callers, and the tenant guards
-- refuse a caller who has no organization (20261011211225). The fourth guarded
-- reader, restock_projection_for_org, was dropped in 20261101141100.
--
-- current_organization_id() is NULL for a soft-removed member, a member of a
-- deleted org, and a signed-up account with no users row. The guards compared
-- `p_org <> current_organization_id()`, which is NULL for exactly those callers,
-- so the IF never fired. Removed members keep a valid session until it expires,
-- so this was a live path. These cases pin the NULL-safe form and the revoke.
\i supabase/tests/setup.sql
begin;
select plan(12);

-- Ids live in transaction-local settings, not temp tables: a temp table becomes
-- unreadable once a test switches to `authenticated` (see 20260801_ai_credit).
do $$
declare a record; b record;
begin
  select * into a from test_make_org('GuardOrg');
  select * into b from test_make_org('NeighbourOrg');
  perform set_config('test.org',   a.org_id::text,  true);
  perform set_config('test.user',  a.user_id::text, true);
  perform set_config('test.other', b.org_id::text,  true);
end $$;

create or replace function t_org()   returns uuid language sql stable as
  $$ select current_setting('test.org')::uuid $$;
create or replace function t_other() returns uuid language sql stable as
  $$ select current_setting('test.other')::uuid $$;
create or replace function t_user()  returns uuid language sql stable as
  $$ select current_setting('test.user')::uuid $$;

/** Carry a user's JWT while staying the owner role, which holds EXECUTE: this
    is what a SECURITY DEFINER caller looks like from inside the writer. */
create or replace function t_claims_only(p_user uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', p_user::text, true);
  perform set_config('request.jwt.claims',
    json_build_object('sub', p_user, 'role', 'authenticated')::text, true);
end $$;

-- ---------------------------------------------------------------------------
-- 1-3. Grants. Asserted from the catalog: a permission-denied raised inside
--      throws_ok() after SET ROLE crashes the backend.
-- ---------------------------------------------------------------------------
select function_privs_are(
  'public', 'apply_inventory_change',
  array['uuid', 'uuid', 'integer', 'inventory_change_source_t', 'uuid', 'text', 'uuid'],
  'authenticated', array[]::text[],
  'signed-in accounts cannot call the stock writer directly'
);
select function_privs_are(
  'public', 'apply_inventory_change',
  array['uuid', 'uuid', 'integer', 'inventory_change_source_t', 'uuid', 'text', 'uuid'],
  'anon', array[]::text[],
  'anonymous callers cannot call the stock writer'
);
select function_privs_are(
  'public', 'apply_inventory_change',
  array['uuid', 'uuid', 'integer', 'inventory_change_source_t', 'uuid', 'text', 'uuid'],
  'service_role', array['EXECUTE'],
  'the service role keeps the stock writer'
);

-- ---------------------------------------------------------------------------
-- 4-5. An active member is unaffected: their own org reads, a neighbour's does not.
-- ---------------------------------------------------------------------------
select test_set_auth_uid(t_user());

select lives_ok(
  $$ select * from price_history_for_item(t_org(), gen_random_uuid(), now() - interval '1 year') $$,
  'an active member still reads their own price history'
);
select throws_ok(
  $$ select * from price_history_for_item(t_other(), gen_random_uuid(), now() - interval '1 year') $$,
  'P0001', 'forbidden',
  'an active member cannot read a neighbour''s price history'
);

-- ---------------------------------------------------------------------------
-- 6-7. A soft-removed member is refused by every reader.
-- ---------------------------------------------------------------------------
reset role;
update users set removed_at = now() where id = t_user();
select test_set_auth_uid(t_user());

select throws_ok(
  $$ select * from price_history_for_item(t_other(), gen_random_uuid(), now() - interval '1 year') $$,
  'P0001', 'forbidden',
  'a removed member cannot read a neighbour''s price history'
);
select throws_ok(
  $$ select * from vendor_offers_for_item(t_other(), gen_random_uuid()) $$,
  'P0001', 'forbidden',
  'a removed member cannot read a neighbour''s supplier offers'
);

-- ---------------------------------------------------------------------------
-- 8. A signed-up account with no users row is refused too.
-- ---------------------------------------------------------------------------
reset role;
select test_set_auth_uid('00000000-0000-4000-8000-0000000000aa'::uuid);

select throws_ok(
  $$ select * from price_history_for_item(t_other(), gen_random_uuid(), now() - interval '1 year') $$,
  'P0001', 'forbidden',
  'an account with no organization cannot read another org''s price history'
);

-- ---------------------------------------------------------------------------
-- 9-10. The writer's own guard, reached the way a definer caller reaches it:
--        the owner role (which holds EXECUTE) carrying the caller's JWT.
-- ---------------------------------------------------------------------------
reset role;
select t_claims_only(t_user());

select throws_ok(
  $$ select apply_inventory_change(t_other(), gen_random_uuid(), -1, 'camera'::inventory_change_source_t) $$,
  'P0001', 'forbidden: caller org does not match p_org',
  'a removed member''s JWT cannot write another org''s stock through a definer caller'
);

select t_claims_only('00000000-0000-4000-8000-0000000000aa'::uuid);

select throws_ok(
  $$ select apply_inventory_change(t_other(), gen_random_uuid(), -1, 'camera'::inventory_change_source_t) $$,
  'P0001', 'forbidden: caller org does not match p_org',
  'an account with no organization cannot write any org''s stock'
);

-- ---------------------------------------------------------------------------
-- 11-12. The trusted paths still pass the guard. An unknown item proves it:
--        the call gets past the guard and fails on the item lookup instead.
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claims', '{"role":"service_role"}', true);

select throws_like(
  $$ select apply_inventory_change(t_other(), '00000000-0000-4000-8000-0000000000bb'::uuid, -1, 'camera'::inventory_change_source_t) $$,
  'inventory_items % not found in organization %',
  'the service role passes the guard and reaches the item lookup'
);
select lives_ok(
  $$ select * from vendor_offers_for_item(t_other(), gen_random_uuid()) $$,
  'the service role still reads supplier offers for any org'
);

select * from finish();
rollback;
