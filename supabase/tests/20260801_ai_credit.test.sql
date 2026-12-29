-- AI credit ledger: the funding rule, the tenant guard, and the money CHECKs.
--
-- Why this file exists: the included-vs-purchased decision is PL/pgSQL inside
-- `record_ai_spend`, and it was covered by nothing. The TypeScript `fundingFor`
-- that mirrored it has been deleted — it was a second implementation of a money
-- rule, and the SQL is the one that executes. Changing `<` to `<=` in the
-- funding branch funds one extra call from `included` for every org, forever,
-- and no unit test can see it.
--
-- Two of this feature's defects were caught by hand against prod rather than in
-- CI: `ai_credit_state` threw 42804 on every call (sum(bigint) returns numeric),
-- and the three RPCs were executable by `anon` with a guard that short-circuited
-- for exactly that caller. Both are the kind of thing this file catches.
--
-- Metering writes run with a service_role JWT because record_ai_spend is
-- granted to service_role only — the app always reaches it through
-- createServiceRoleClient(), and a user-reachable ledger writer would let a
-- tenant forge its own spend.
\i supabase/tests/setup.sql
begin;
select plan(24);

-- ---------------------------------------------------------------------------
-- Fixtures: two orgs, so cross-tenant assertions have a real neighbour.
--
-- Ids are stashed in transaction-local settings rather than temp tables. Temp
-- tables are owned by the session role, so once a test switches to
-- `authenticated` they become unreadable — and reading one from a SECURITY
-- DEFINER helper (which switches back to the owner and reaches into another
-- role's temp schema) crashed the backend outright. current_setting() needs no
-- privileges and is unaffected by SET ROLE.
-- ---------------------------------------------------------------------------
do $$
declare a record; b record;
begin
  select * into a from test_make_org('CreditOrg');
  select * into b from test_make_org('OtherOrg');
  perform set_config('test.org',   a.org_id::text,  true);
  perform set_config('test.user',  a.user_id::text, true);
  perform set_config('test.other', b.org_id::text,  true);
  select * into a from test_make_org('BoundaryOrg');
  perform set_config('test.boundary', a.org_id::text, true);
  -- Exercise the $10 non-trial Starter ledger boundary. Trial defaults now
  -- include one $60 camera slot and have their own camera_slot_ai_credit test.
  update organizations set billing_status = 'active' where id in (
    current_setting('test.org')::uuid, current_setting('test.other')::uuid, a.org_id);
end $$;

create or replace function t_org()   returns uuid language sql stable as
  $$ select current_setting('test.org')::uuid $$;
create or replace function t_other() returns uuid language sql stable as
  $$ select current_setting('test.other')::uuid $$;
create or replace function t_user()  returns uuid language sql stable as
  $$ select current_setting('test.user')::uuid $$;
create or replace function t_boundary() returns uuid language sql stable as
  $$ select current_setting('test.boundary')::uuid $$;

/** Act as the service role (what the app's metering client is). */
create or replace function t_as_service() returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
  execute 'set local role postgres';
end $$;

/** Spend `p_cost` micro-dollars and return which bucket funded it. */
create or replace function t_spend(p_org uuid, p_cost bigint) returns text
language plpgsql as $$
begin
  perform t_as_service();
  perform record_ai_spend(p_org, 'claude-haiku-4-5', 'anthropic', 'chat', 1, 1, 0, 0, p_cost);
  return (select funded_by from ai_call_log
           where organization_id = p_org and cost_micros is not distinct from p_cost
           order by occurred_at desc limit 1);
end $$;

-- Every assertion below reads or writes the ledger, so run them as the service
-- role — which is what the app's metering client is. pgTAP's default session
-- carries no JWT, and the tenant guard denies that deliberately.
select t_as_service();

-- ---------------------------------------------------------------------------
-- 1-2. Non-trial Starter has its full base allowance with no invoice bootstrap.
-- ---------------------------------------------------------------------------
select is(
  (select ai_included_micros from organizations where id = t_org()),
  10000000::bigint,
  'non-trial Starter has its $10.00 monthly base allowance'
);
select is(
  (select included_used_micros from ai_credit_state(t_org())),
  0::bigint,
  'a new org has spent nothing'
);

-- ---------------------------------------------------------------------------
-- 3-6. The funding rule.
-- ---------------------------------------------------------------------------
select is(t_spend(t_org(), 1000), 'included',
  'spend within the allowance is funded from included');

-- Consume the rest of the allowance exactly.
select is(t_spend(t_org(), 9999000), 'included',
  'the call that exactly exhausts the allowance is still funded from included');

select is(
  (select included_used_micros from ai_credit_state(t_org())),
  10000000::bigint,
  'included_used now equals the full allowance'
);

-- Exhausted, nothing purchased: the overshoot must NOT be charged to a
-- purchased balance that does not exist (that would drive it negative).
select is(t_spend(t_org(), 500), 'included',
  'an overshoot with no purchased credit is still attributed to included');

-- ---------------------------------------------------------------------------
-- 7-9. Purchased credit takes over only once included is gone.
-- ---------------------------------------------------------------------------
insert into ai_credit_purchase (organization_id, amount_micros, stripe_session_id)
values (t_org(), 25000000, 'cs_pgtap_1');

select is(t_spend(t_org(), 2000), 'purchased',
  'once the allowance is exhausted, spend is funded from purchased credit');

select is(
  (select purchased_spent_micros from ai_credit_state(t_org())),
  2000::bigint,
  'purchased_spent counts only purchased-funded rows'
);

select is(
  (select purchased_granted_micros - purchased_spent_micros from ai_credit_state(t_org())),
  24998000::bigint,
  'purchased remaining is granted minus purchased-funded spend'
);

-- ---------------------------------------------------------------------------
-- The EXACT boundary, on an org that has not overshot.
--
-- This is the assertion that pins `<` rather than `<=` in the funding branch.
-- The sequence above overshoots the allowance before buying credit, so
-- included_used is already GREATER than the allowance by then and both
-- operators behave identically. Here included_used lands exactly ON the
-- allowance with purchased credit available: `<` correctly falls through to
-- purchased, `<=` wrongly funds one more call from included — for every org,
-- every month, forever.
-- ---------------------------------------------------------------------------
select is(t_spend(t_boundary(), 10000000), 'included',
  'the call that lands exactly on the allowance is funded from included');

insert into ai_credit_purchase (organization_id, amount_micros, stripe_session_id)
values (t_boundary(), 10000000, 'cs_pgtap_boundary');

select is(t_spend(t_boundary(), 700), 'purchased',
  'with included_used EXACTLY equal to the allowance, the next call draws purchased');

-- ---------------------------------------------------------------------------
-- 10. Month rollover: included resets, purchased does not.
--     included_used is filtered to the current UTC month; purchased_spent is
--     all-time. Backdate the included rows and the allowance must come back
--     while the purchased balance stays drawn down.
-- ---------------------------------------------------------------------------
update ai_call_log
   set occurred_at = date_trunc('month', now() at time zone 'utc') at time zone 'utc'
                     - interval '1 day'
 where organization_id = t_org();

select is(
  (select included_used_micros from ai_credit_state(t_org())),
  0::bigint,
  'included_used resets at the UTC month boundary'
);
select is(
  (select purchased_spent_micros from ai_credit_state(t_org())),
  2000::bigint,
  'purchased spend does NOT reset — bought credit never expires'
);

-- ---------------------------------------------------------------------------
-- 11. A NULL cost (unpriced model) is excluded from the sums.
--     This is the shape that makes an unpriced model ungateable, so it is
--     pinned deliberately rather than left as incidental behaviour.
-- ---------------------------------------------------------------------------
select lives_ok(
  $$ select t_spend(t_other(), null) $$,
  'a call with unknown cost is still recorded'
);
select is(
  (select included_used_micros from ai_credit_state(t_other())),
  0::bigint,
  'a NULL-cost row contributes nothing to the balance (sum skips NULL)'
);

-- ---------------------------------------------------------------------------
-- 12-14. Money integrity CHECKs.
-- ---------------------------------------------------------------------------
select throws_ok(
  $$ insert into ai_call_log (organization_id, model, cost_micros, funded_by)
     values (t_org(), 'm', -1, 'included') $$,
  23514,
  null,
  'a negative cost is rejected — it would CREDIT the org'
);

select throws_ok(
  $$ insert into ai_call_log (organization_id, model, cost_micros, funded_by)
     values (t_org(), 'm', 1, 'somewhere_else') $$,
  23514,
  null,
  'an unknown funded_by is rejected — it would drop the row from BOTH sums'
);

select throws_ok(
  $$ insert into ai_credit_purchase (organization_id, amount_micros, stripe_session_id)
     values (t_org(), 10000000, 'cs_pgtap_1') $$,
  23505,
  null,
  'a duplicate stripe_session_id is rejected — exactly-once grant is enforced by the DB, not by app code'
);

-- ---------------------------------------------------------------------------
-- 15-16. Tenant guard. An authenticated caller may not touch another org.
-- ---------------------------------------------------------------------------
select test_set_auth_uid(t_user());

select throws_ok(
  $$ select * from ai_credit_state(t_other()) $$,
  'P0001',
  'forbidden: caller may not read AI credit for this organization',
  'an authenticated user cannot read another org''s AI credit'
);

-- The same guard, for a member whose access was REVOKED.
--
-- current_organization_id() returns NULL for a soft-removed member, and
-- `p_org <> NULL` evaluates to NULL, not true — so the `if` never fires and the
-- guard silently opens for exactly the caller it most needs to stop. Only
-- `is distinct from` is NULL-safe. Removed members keep a valid session until it
-- expires, so this is a live path, not a theoretical one.
reset role;
update users set removed_at = now() where id = t_user();
select test_set_auth_uid(t_user());

select throws_ok(
  $$ select * from ai_credit_state(t_other()) $$,
  'P0001',
  'forbidden: caller may not read AI credit for this organization',
  'a soft-removed member is still denied — the guard is NULL-safe'
);

-- ---------------------------------------------------------------------------
-- 18-21. Grants. Asserted from the catalog rather than by attempting a call:
--        a permission-denied raised inside throws_ok() after a SET ROLE crashes
--        the backend, and the catalog is the stronger claim anyway — it holds
--        regardless of whether any test happens to exercise the path.
--
--        record_ai_spend is the LEDGER WRITER. It must be service_role only:
--        a user-reachable writer lets a tenant forge its own spend, and the
--        read RPCs must not be reachable unauthenticated at all.
-- ---------------------------------------------------------------------------
reset role;

select ok(
  not has_function_privilege('authenticated',
    'public.record_ai_spend(uuid, text, text, text, integer, integer, integer, integer, bigint)'::regprocedure,
    'EXECUTE'),
  'authenticated cannot execute the ledger writer'
);
select ok(
  not has_function_privilege('anon',
    'public.record_ai_spend(uuid, text, text, text, integer, integer, integer, integer, bigint)'::regprocedure,
    'EXECUTE'),
  'anon cannot execute the ledger writer'
);
select ok(
  not has_function_privilege('anon', 'public.ai_credit_state(uuid)'::regprocedure, 'EXECUTE'),
  'anon cannot read AI credit'
);
select ok(
  not has_function_privilege('anon', 'public.ai_spend_by_kind(uuid)'::regprocedure, 'EXECUTE'),
  'anon cannot read the AI spend breakdown'
);

select * from finish();
rollback;
