-- Tenant-scoping invariant across EVERY org-scoped table.
--
-- Complements `rls_tenant_isolation.test.sql`, which proves real row-level
-- denial (SELECT / INSERT WITH CHECK / soft-remove) against ONE table,
-- `vendors`. That test is the deeper proof; this one is the wider net. The
-- foundations audit flagged the gap: 39 tables carry `organization_id` and only
-- one of them had any negative test, so a future table shipped with RLS enabled
-- but a permissive `using (true)` policy would be caught by nothing.
--
-- Why structural assertions rather than a row-visibility loop over all 39:
-- generically seeding arbitrary tables means satisfying every NOT NULL and FK
-- on each, and on a fresh CI database an unseeded loop returns 0 rows for both
-- tenants and passes vacuously. A test that cannot fail is worse than no test —
-- that is the exact failure this audit was chartered to remove. So the sweeps
-- below read `pg_class` / `pg_policy`, which are populated regardless of data,
-- and the seeded row-level check at the end proves denial on real rows.
\i supabase/tests/setup.sql
begin;
select plan(8);

-- (0) Population control. Every assertion below is `count(violations) = 0` over a
--     filtered candidate set, so if the filter ever matches nothing for the WRONG
--     reason — a typo'd attname, the wrong nspname, a narrowed relkind — they all
--     pass forever. Assertion (4) is the same idea applied to (3); this is it
--     applied to (1) and (2). 39 org-scoped tables existed when this was written.
select cmp_ok(
  (
    select count(*)::int
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relkind in ('r', 'p')
      and exists (
        select 1 from pg_attribute a
        where a.attrelid = c.oid and a.attname = 'organization_id'
          and a.attnum > 0 and not a.attisdropped
      )
  ),
  '>=', 30,
  '(0) the sweep sees a non-empty org-scoped table population'
);

-- (1) Every table with an `organization_id` column must have RLS enabled.
--     A table added without it is silently readable by any authenticated user.
select is(
  (
    select count(*)::int
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relkind in ('r', 'p')  -- 'p' = partitioned
      and not c.relrowsecurity
      and exists (
        select 1 from pg_attribute a
        where a.attrelid = c.oid
          and a.attname = 'organization_id'
          and a.attnum > 0
          and not a.attisdropped
      )
  ),
  0,
  '(1) every table with organization_id has RLS enabled'
);

-- (2) No PERMISSIVE read policy on an org-scoped table may ignore the tenant.
--     A permissive policy is OR-ed with the others, so a single `using (true)`
--     defeats every sibling policy on the table. Accepted qualifiers are ones
--     that mention organization_id / current_organization_id, or the literal
--     `false` (deny-all, used by the service-role-only tables such as
--     canonical_redirects — denying everything is safe).
--     WS8-H6 also permits one dedicated operator role to read three agents
--     metadata columns across tenants. Bind that exception to the exact table,
--     policy, SELECT command and sole role, with no non-superuser able to inherit
--     or SET ROLE to it. fleet_preflight_read_role.test.sql
--     proves its column grants, bounded rows and unchanged API-role isolation.
select is(
  (
    select count(*)::int
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    join pg_policy p on p.polrelid = c.oid
    where n.nspname = 'public'
      and c.relkind in ('r', 'p')  -- 'p' = partitioned
      and p.polpermissive
      and p.polcmd in ('r', '*')            -- SELECT and ALL
      and exists (
        select 1 from pg_attribute a
        where a.attrelid = c.oid
          and a.attname = 'organization_id'
          and a.attnum > 0
          and not a.attisdropped
      )
      and coalesce(pg_get_expr(p.polqual, p.polrelid), '') !~* 'organization_id'  -- also matches current_organization_id()
      and coalesce(btrim(pg_get_expr(p.polqual, p.polrelid)), '') <> 'false'
      and not (
        c.oid = 'public.agents'::regclass
        and p.polname = 'agents_fleet_preflight_read'
        and p.polcmd = 'r'
        and p.polroles = array['pm_fleet_preflight'::regrole::oid]
        and not exists (
          select 1 from pg_roles r
          where not r.rolsuper and r.oid <> 'pm_fleet_preflight'::regrole
            and (pg_has_role(r.oid, 'pm_fleet_preflight', 'USAGE')
              or pg_has_role(r.oid, 'pm_fleet_preflight', 'SET'))
        )
      )
  ),
  0,
  '(2) no permissive read policy on an org-scoped table ignores the tenant'
);

-- Seeded row-level denial on a SECOND table (the existing suite covers vendors).
-- `users` is populated by test_make_org for both tenants, so this is real data,
-- not an empty-table tautology.
do $$
declare
  v_a uuid; v_a_u uuid; v_b uuid; v_b_u uuid;
begin
  select org_id, user_id into v_a, v_a_u from test_make_org('rls_scope_a');
  select org_id, user_id into v_b, v_b_u from test_make_org('rls_scope_b');
  perform set_config('test.a_user', v_a_u::text, false);
  perform set_config('test.b_user', v_b_u::text, false);
end $$;

select test_set_auth_uid(current_setting('test.a_user')::uuid);

-- (3) Tenant A cannot see tenant B's user row.
select is(
  (select count(*)::int from users where id = current_setting('test.b_user')::uuid),
  0,
  '(3) RLS hides another org''s users row'
);

-- (4) ...and A still sees its OWN row. Without this, (3) would also pass if the
--     policy denied everything, which would hide a broken-but-closed policy
--     behind a green test.
select is(
  (select count(*)::int from users where id = current_setting('test.a_user')::uuid),
  1,
  '(4) RLS still allows reading own-org users row'
);

-- (5) The WRITE side. Assertions (1)/(2) only read `polqual`, which governs
--     SELECT/UPDATE-visibility. A policy with `using (organization_id = ...)` and
--     `with check (true)` passes them while letting tenant A insert rows INTO
--     tenant B's org — a cross-tenant write, arguably worse than a read. This
--     sweeps `polwithcheck` for INSERT ('a'), UPDATE ('w') and ALL ('*').
select is(
  (
    select count(*)::int
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    join pg_policy p on p.polrelid = c.oid
    where n.nspname = 'public'
      and c.relkind in ('r', 'p')
      and p.polpermissive
      and p.polcmd in ('a', 'w', '*')
      and p.polwithcheck is not null
      and exists (
        select 1 from pg_attribute a
        where a.attrelid = c.oid and a.attname = 'organization_id'
          and a.attnum > 0 and not a.attisdropped
      )
      and coalesce(pg_get_expr(p.polwithcheck, p.polrelid), '') !~* 'organization_id'
      and coalesce(btrim(pg_get_expr(p.polwithcheck, p.polrelid)), '') <> 'false'
  ),
  0,
  '(5) no permissive write policy on an org-scoped table ignores the tenant'
);

-- (6) The ROW-TARGETING side of writes. Assertion (2) sweeps `polqual` for
--     SELECT ('r') and ALL ('*'); assertion (5) sweeps `polwithcheck` for
--     INSERT ('a'), UPDATE ('w') and ALL ('*'). That leaves `polqual` on DELETE
--     ('d') and UPDATE ('w') — the clause deciding WHICH EXISTING ROWS a
--     statement may target — swept by nothing, so `for delete using (true)`
--     passed all six.
--
--     DELETE is the sharp edge: a Postgres DELETE policy has no WITH CHECK at
--     all, so `polqual` is its ONLY tenant guard and (5) can never back it up.
--     For UPDATE, WITH CHECK constrains only the row's post-image, so an open
--     USING still lets one tenant address another's rows.
select is(
  (
    select count(*)::int
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    join pg_policy p on p.polrelid = c.oid
    where n.nspname = 'public'
      and c.relkind in ('r', 'p')
      and p.polpermissive
      and p.polcmd in ('d', 'w')            -- DELETE and UPDATE row-targeting
      and exists (
        select 1 from pg_attribute a
        where a.attrelid = c.oid and a.attname = 'organization_id'
          and a.attnum > 0 and not a.attisdropped
      )
      and coalesce(pg_get_expr(p.polqual, p.polrelid), '') !~* 'organization_id'
      and coalesce(btrim(pg_get_expr(p.polqual, p.polrelid)), '') <> 'false'
  ),
  0,
  '(6) no permissive delete/update policy on an org-scoped table ignores the tenant'
);

-- (7) Population control for (6), the same guard assertion (0) gives (1)/(2).
--     (6) is `count(violations) = 0` over a filter keyed on `polcmd`, which is
--     `"char"` — a typo'd literal or a narrowed relkind yields an empty
--     candidate set and (6) then passes forever while checking nothing.
--     Measured at 30 when this was written (13 DELETE + 17 UPDATE); the floor
--     is set below that so ordinary policy churn doesn't trip it, but a filter
--     that stops matching does.
select cmp_ok(
  (
    select count(*)::int
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    join pg_policy p on p.polrelid = c.oid
    where n.nspname = 'public'
      and c.relkind in ('r', 'p')
      and p.polpermissive
      and p.polcmd in ('d', 'w')
      and exists (
        select 1 from pg_attribute a
        where a.attrelid = c.oid and a.attname = 'organization_id'
          and a.attnum > 0 and not a.attisdropped
      )
  ),
  '>=', 20,
  '(7) the delete/update sweep sees a non-empty policy population'
);

select * from finish();
rollback;
