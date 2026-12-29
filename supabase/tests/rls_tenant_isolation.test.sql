-- Foundation Spec v2 §4.5 — the RLS test discipline the spec requires and that
-- the suite was missing. Asserts the three tenant-isolation invariants directly
-- against RLS (not just RPC gate logic):
--   (a) User A cannot SELECT User B's org data.
--   (b) User A cannot INSERT a row scoped to another org (WITH CHECK).
--   (c) A soft-removed member loses read access to their org.
\i supabase/tests/setup.sql
begin;
select plan(4);

-- Two tenants, a vendor in each. Created as postgres (bypasses RLS for seeding).
-- Stash B's org id + A's user id in session GUCs so we can reference them after
-- switching to the `authenticated` role (where RLS would hide B's org row).
do $$
declare
  v_acme uuid; v_acme_u uuid; v_beta uuid; v_beta_u uuid;
begin
  select org_id, user_id into v_acme, v_acme_u from test_make_org('rls_acme');
  select org_id, user_id into v_beta, v_beta_u from test_make_org('rls_beta');
  insert into vendors (organization_id, name) values (v_acme, 'Acme Vendor');
  insert into vendors (organization_id, name) values (v_beta, 'Beta Vendor');
  perform set_config('test.beta_org', v_beta::text, false);
  perform set_config('test.acme_user', v_acme_u::text, false);
end $$;

-- Authenticate as the acme owner.
select test_set_auth_uid(current_setting('test.acme_user')::uuid);

-- (a) cross-org SELECT is denied — acme cannot see beta's vendor.
select is(
  (select count(*)::int from vendors where name = 'Beta Vendor'),
  0,
  '(a) RLS hides another org''s rows from SELECT'
);

-- ...but acme still sees its own org's vendor.
select is(
  (select count(*)::int from vendors where name = 'Acme Vendor'),
  1,
  '(a) RLS still allows reading own-org rows'
);

-- (b) cross-org INSERT is denied — acme cannot write a row scoped to beta's org
-- (RLS WITH CHECK / privilege denial, SQLSTATE 42501).
select throws_ok(
  $$insert into vendors (organization_id, name)
    values (current_setting('test.beta_org')::uuid, 'Sneaky')$$,
  '42501',
  null,
  '(b) RLS WITH CHECK blocks inserting a row scoped to another org'
);

-- (c) soft-removed member loses read: current_organization_id() returns null,
-- so even own-org rows become invisible.
do $$
begin
  set local role postgres;
  update users set removed_at = now() where id = current_setting('test.acme_user')::uuid;
  perform test_set_auth_uid(current_setting('test.acme_user')::uuid);
end $$;

select is(
  (select count(*)::int from vendors where name = 'Acme Vendor'),
  0,
  '(c) a soft-removed member loses read access to their org'
);

select * from finish();
rollback;
