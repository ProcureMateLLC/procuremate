-- Structural fingerprint of the `public` schema, as a sorted line-per-object list.
--
-- WHY THIS FILE EXISTS
--
-- Migrations are applied to production out-of-band (Supabase MCP), so "the repo
-- is the source of truth" is an aspiration with no mechanism behind it. The
-- 2026-07-20 readiness pass found what that costs: three migrations applied to
-- prod whose `.sql` was never committed (squash-merges dropped them), one of
-- which had NO SOURCE ANYWHERE IN GIT and had to be reconstructed from prod
-- introspection. Plus a duplicate version prefix, 19 ledger rows drifted, 7
-- applied-but-unrecorded, and indexes existing on one side only.
--
-- That pass proved parity with an extended structural fingerprint (641 objects)
-- and then threw the query away — so it VERIFIED once instead of GUARDING. This
-- is that query, committed, so the check can be re-run instead of re-derived.
--
-- USAGE
--
--   psql "$DB_URL" -A -t -X -f scripts/schema-fingerprint.sql > /tmp/fp-prod.txt
--   psql "$LOCAL"  -A -t -X -f scripts/schema-fingerprint.sql > /tmp/fp-local.txt
--   diff /tmp/fp-prod.txt /tmp/fp-local.txt
--
-- `-A -t -X` matters: psql's default ALIGNED output pads and wraps every line,
-- which makes the diff meaningless..
--
-- WHAT IT IS NOT
--
-- Not a data check, and not a substitute for the migration ledger. It compares
-- STRUCTURE. Two databases can share a fingerprint while their
-- `supabase_migrations.schema_migrations` rows disagree — that is a separate
-- (and also real) drift, covered in the runbook.
--
-- Read-only: every statement below is a SELECT.

-- Collapse ALL whitespace runs to single spaces before emitting.
--
-- `pg_get_functiondef`, `pg_get_triggerdef` and policy expressions embed real
-- newlines, so without this a single function spans a dozen output lines and
-- `diff` reports insertions that are actually one object shifting position —
-- the fingerprint's one-line-per-object contract silently breaks. It also
-- absorbs cosmetic reformatting, which Postgres varies across server versions;
-- a structural comparison should not fail because a minor upgrade re-indented
-- a policy qual.
select regexp_replace(line, '\s+', ' ', 'g') as line
from (
  -- Tables, with RLS state. RLS is part of the shape: a table that exists on
  -- both sides but has row security off in one is the exact defect
  -- rls_tenant_scoping_all_tables.test.sql assertion (1) exists to catch, and
  -- prod's out-of-band `ensure_rls` event trigger silently repairs it there
  -- while repo-built databases inherit it unrepaired.
  select format('table    %s rls=%s force=%s', c.relname, c.relrowsecurity, c.relforcerowsecurity) as line
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind in ('r', 'p')

  union all

  select format(
    'column   %s.%s %s null=%s default=%s',
    c.relname, a.attname, format_type(a.atttypid, a.atttypmod), not a.attnotnull,
    coalesce(pg_get_expr(d.adbin, d.adrelid), '-')
  )
  from pg_attribute a
  join pg_class c on c.oid = a.attrelid
  join pg_namespace n on n.oid = c.relnamespace
  left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
  where n.nspname = 'public' and c.relkind in ('r', 'p')
    and a.attnum > 0 and not a.attisdropped

  union all

  -- Constraint DEFINITIONS, not just names: a foreign key repointed or a check
  -- loosened keeps its name while changing what it enforces.
  select format('constr   %s.%s %s', c.relname, con.conname, pg_get_constraintdef(con.oid))
  from pg_constraint con
  join pg_class c on c.oid = con.conrelid
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public'

  union all

  select format('index    %s', indexdef)
  from pg_indexes
  where schemaname = 'public'

  union all

  -- Policies with their expressions. Names alone would miss a `using (true)`
  -- replacing a tenant-scoped qual.
  select format(
    'policy   %s.%s cmd=%s permissive=%s roles=%s using=%s check=%s',
    c.relname, p.polname, p.polcmd, p.polpermissive,
    coalesce((select string_agg(r.rolname, ',' order by r.rolname)
              from pg_roles r where r.oid = any(p.polroles)), 'public'),
    coalesce(pg_get_expr(p.polqual, p.polrelid), '-'),
    coalesce(pg_get_expr(p.polwithcheck, p.polrelid), '-')
  )
  from pg_policy p
  join pg_class c on c.oid = p.polrelid
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public'

  union all

  -- Functions by signature + security posture. `prosecdef` is load-bearing:
  -- a guarded RPC silently switching from SECURITY DEFINER to INVOKER (or the
  -- reverse) changes who it runs as without changing its name or body shape.
  select format(
    'function %s(%s) returns %s secdef=%s volatile=%s',
    p.proname, pg_get_function_identity_arguments(p.oid),
    pg_get_function_result(p.oid), p.prosecdef, p.provolatile
  )
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public'

  union all

  -- User triggers only; `tgisinternal` excludes the ones Postgres creates to
  -- implement FK constraints, which are already covered by `constr` above.
  select format('trigger  %s.%s %s', c.relname, t.tgname, pg_get_triggerdef(t.oid))
  from pg_trigger t
  join pg_class c on c.oid = t.tgrelid
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and not t.tgisinternal

  union all

  -- Enum labels IN ORDER: appending a value is compatible, reordering is not,
  -- and both are invisible if you only compare type names.
  select format(
    'enum     %s [%s]', t.typname,
    (select string_agg(e.enumlabel, ',' order by e.enumsortorder)
     from pg_enum e where e.enumtypid = t.oid)
  )
  from pg_type t
  join pg_namespace n on n.oid = t.typnamespace
  where n.nspname = 'public' and t.typtype = 'e'
) f
-- Sort on the NORMALIZED line (column 1) so the output is byte-stable across
-- runs and hosts; an unsorted UNION would produce a diff full of pure ordering
-- noise. Sorting on the raw `line` instead would order by the pre-collapse text
-- and could interleave differently once whitespace is squashed.
order by 1;
