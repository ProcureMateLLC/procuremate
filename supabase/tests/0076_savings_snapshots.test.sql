\i supabase/tests/setup.sql
begin;
select plan(5);

select has_table('public', 'savings_snapshots', 'savings_snapshots table exists');
select has_column('public', 'savings_snapshots', 'total_available_savings', 'has total_available_savings');

-- Seed two orgs; stash ids in transaction-local GUCs (readable after the role switch).
do $$
declare
  v_org uuid; v_user uuid; v_org2 uuid; v_user2 uuid;
begin
  select org_id, user_id into v_org,  v_user  from test_make_org('SnapOrg');
  select org_id, user_id into v_org2, v_user2 from test_make_org('OtherSnapOrg');

  insert into savings_snapshots (organization_id, captured_on, total_available_savings, rec_count)
    values (v_org,  '2026-06-01', 1200, 4);
  insert into savings_snapshots (organization_id, captured_on, total_available_savings, rec_count)
    values (v_org2, '2026-06-01', 999, 9);

  perform set_config('test.snap_org', v_org::text, true);

  -- Uniqueness check: a second insert for the same (org, day) must raise 23505.
  -- Done here as postgres (before the role switch) so RLS doesn't intercept it
  -- with a 42501 before the constraint is even evaluated.
  begin
    insert into savings_snapshots (organization_id, captured_on, total_available_savings, rec_count)
      values (v_org, '2026-06-01', 50, 1);
    raise exception 'expected unique violation but insert succeeded';
  exception when unique_violation then
    -- expected: fall through
  end;

  perform test_set_auth_uid(v_user);
end $$;

select ok(true, 'duplicate (org, captured_on) rejected');

-- RLS: the SnapOrg user sees its own snapshot...
select is(
  (select count(*)::int from savings_snapshots
     where organization_id = current_setting('test.snap_org')::uuid),
  1, 'own-org snapshot is visible');

-- ...and zero rows for any other org (cross-tenant isolation).
select is(
  (select count(*)::int from savings_snapshots
     where organization_id <> current_setting('test.snap_org')::uuid),
  0, 'other orgs hidden by RLS');

select finish();
rollback;
