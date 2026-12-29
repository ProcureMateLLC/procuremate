\i supabase/tests/setup.sql
begin;
select plan(8);

-- ---------------------------------------------------------------------------
-- Location Spec v1 §2/§3 — the locations table and the create_org_with_locations
-- RPC that the redesigned onboarding confirms through (migration 0071).
-- ---------------------------------------------------------------------------

-- 1) The Location object exists (§2.2).
select has_table('locations');

-- 2) Strict tenant isolation: select/insert/update/delete policies.
select is(
  (select count(*)::int from pg_policies
     where schemaname = 'public' and tablename = 'locations'),
  4,
  'locations has 4 RLS policies'
);

-- A brand-new owner (no org yet) confirms onboarding. Duplicate and blank
-- location names must collapse to distinct, trimmed rows (§3.3 normalization).
do $$
declare
  v_user uuid := gen_random_uuid();
  v_org  uuid;
begin
  insert into auth.users
    (id, email, created_at, updated_at, raw_app_meta_data, raw_user_meta_data, is_super_admin, encrypted_password)
    values (v_user, 'newowner@example.test', now(), now(), '{}'::jsonb, '{}'::jsonb, false, '');
  perform test_set_auth_uid(v_user);
  v_org := create_org_with_locations(
    'Maple Grove Care',
    'nursing_home',
    array['Main supply room', 'Medication room', 'main supply room', '  ', ''],
    'Assisted living',
    'smart'
  );
  perform set_config('test.org_id', v_org::text, true);
  perform set_config('test.user_id', v_user::text, true);
end $$;
set local role postgres;

-- 3) Onboarding is marked complete in the same transaction (§3.4).
select is(
  (select onboarding_status::text from organizations
     where id = current_setting('test.org_id')::uuid),
  'complete',
  'create_org_with_locations marks onboarding complete'
);
select isnt(
  (select onboarded_at from organizations where id = current_setting('test.org_id')::uuid),
  null,
  'onboarded_at is stamped'
);

-- 4) The specific facility type is preserved verbatim in vertical_subtype.
select is(
  (select vertical_subtype from organizations where id = current_setting('test.org_id')::uuid),
  'Assisted living',
  'facility type label is kept in vertical_subtype'
);

-- 5) Names are de-duplicated (case-insensitive) and blanks dropped.
select is(
  (select count(*)::int from rooms where organization_id = current_setting('test.org_id')::uuid),
  2,
  'duplicate/blank room names collapse to 2 distinct rooms'
);

-- 6) Idempotent re-confirmation: same user reuses the org and backfills only
--    genuinely new locations — no duplicate org, no duplicate rooms.
do $$
declare
  v_user uuid := current_setting('test.user_id')::uuid;
  v_org  uuid;
begin
  perform test_set_auth_uid(v_user);
  v_org := create_org_with_locations(
    'Maple Grove Care',
    'nursing_home',
    array['Main supply room', 'Kitchen'],
    'Assisted living',
    'smart'
  );
  perform set_config('test.org_id2', v_org::text, true);
end $$;
set local role postgres;

select is(
  current_setting('test.org_id2'),
  current_setting('test.org_id'),
  're-confirmation reuses the existing org (no duplicate)'
);
select is(
  (select count(*)::int from rooms where organization_id = current_setting('test.org_id')::uuid),
  3,
  'only the new room (Kitchen) is added; existing room is not duplicated'
);

select * from finish();
rollback;
