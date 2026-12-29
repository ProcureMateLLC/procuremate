\i supabase/tests/setup.sql
begin;
select plan(6);

-- `organizations` is the tenant root and carries the billing columns
-- (`included_locations`, `billing_status`, `plan`). It used to expose a direct
-- UPDATE policy to owners/managers, which — because RLS constrains rows, never
-- columns — let an owner PATCH their own billing allowance straight through
-- PostgREST and zero out their per-location add-on charge.
--
-- What this file pins is that the *only* write path left is a SECURITY DEFINER
-- RPC. Both halves matter: the deny assertions would also pass if writes were
-- broken outright, so the RPC positive control at the bottom is what proves the
-- product still works. The read control at the top does the same for SELECT.

do $$
declare v_org uuid; v_owner uuid;
begin
  set local role postgres;
  select org_id, user_id into v_org, v_owner from test_make_org('orgwrite');

  -- A known starting allowance so the "unchanged" assertion is meaningful
  -- regardless of the column default.
  update organizations
     set included_locations = 1, billing_status = 'active'
   where id = v_org;

  perform set_config('test.org_id', v_org::text, true);
  perform set_config('test.owner_uid', v_owner::text, true);

  -- 'owner' is the most privileged tenant role there is: if the write is
  -- refused here it is refused for everyone.
  perform test_set_auth_uid(v_owner);
end $$;

-- ── Reads are untouched (positive control) ─────────────────────────────────
select is(
  (select count(*)::int from organizations
    where id = current_setting('test.org_id')::uuid),
  1,
  'an owner can still read their own organization'
);

-- ── The billing bypass is closed ───────────────────────────────────────────
-- 42501 = insufficient_privilege. The UPDATE grant is revoked, so this is a
-- hard refusal rather than a silent zero-row update — the failure is loud,
-- which is what we want if any surface ever depends on this path.
select throws_ok(
  format(
    'update organizations set included_locations = 9999 where id = %L',
    current_setting('test.org_id')
  ),
  '42501',
  null,
  'an owner cannot inflate their own included_locations billing allowance'
);

select throws_ok(
  format(
    'update organizations set billing_status = ''active'' where id = %L',
    current_setting('test.org_id')
  ),
  '42501',
  null,
  'an owner cannot write their own billing_status'
);

-- ── ...and nothing actually changed ────────────────────────────────────────
do $$
begin
  set local role postgres;
end $$;

select is(
  (select included_locations from organizations
    where id = current_setting('test.org_id')::uuid),
  1,
  'included_locations is unchanged after the refused writes'
);

-- Structural guard: a future migration re-adding an UPDATE policy would
-- reopen the column-level hole even though the grant is revoked. Fail loudly
-- if one appears, so the decision has to be made deliberately.
select is(
  (select count(*)::int from pg_policies
    where schemaname = 'public' and tablename = 'organizations' and cmd = 'UPDATE'),
  0,
  'organizations has no UPDATE policy: writes are RPC-only by design'
);

-- ── The legitimate RPC path still works (positive control) ─────────────────
-- update_organization_settings is SECURITY DEFINER and resolves the tenant from
-- current_organization_id(), so it is unaffected by the revoked grant. If this
-- regresses, the Settings page cannot save the workspace.
do $$
begin
  set local role postgres;
  perform test_set_auth_uid(current_setting('test.owner_uid')::uuid);
  perform update_organization_settings('{"city":"RPC City"}'::jsonb);
  set local role postgres;
end $$;

select is(
  (select city from organizations
    where id = current_setting('test.org_id')::uuid),
  'RPC City',
  'a SECURITY DEFINER RPC can still write the organization'
);

select * from finish();
rollback;
