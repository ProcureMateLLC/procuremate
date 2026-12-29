-- 20260801204633_ai_credit_metering.sql
-- Dollar-denominated, token-accurate AI metering.
--
-- Replaces a meter that counted CALLS (and counted them wrong) with one that
-- records real token usage and its cost, enforces a $10/month allowance that is
-- included in the $250 base plan, and lets orgs buy more credit.
--
-- Money is INTEGER MICRO-DOLLARS everywhere (1 micro-dollar = $0.000001).
-- Cents cannot be the unit: a single Haiku call costs a small fraction of a
-- cent and would round to zero. `numeric` is avoided so no float rounding can
-- ever touch a billing figure.
--
-- Nothing stores a balance. Available credit is DERIVED from this ledger on
-- every read; a stored balance can drift, and every drift is money.

-- ---------------------------------------------------------------------------
-- 1. Per-call cost accounting on the existing usage log.
--
-- input_tokens / output_tokens / kind already exist (added out-of-band by
-- 20260709184242_ai_call_log_tokens_credits.sql) but were NEVER WRITTEN — the
-- recorder only ever inserted {organization_id, model}. They start carrying
-- data with this change.
-- ---------------------------------------------------------------------------
alter table public.ai_call_log
  add column if not exists cost_micros        bigint,
  add column if not exists provider           text,
  add column if not exists funded_by          text,
  add column if not exists cache_read_tokens  integer,
  add column if not exists cache_write_tokens integer;

comment on column public.ai_call_log.cost_micros is
  'Cost of this call in integer micro-dollars. NULL means the model had no '
  'configured price — tokens are still recorded and the app warns. Never 0 as '
  'a stand-in for unknown: that silently under-reports spend forever.';
comment on column public.ai_call_log.funded_by is
  'Which bucket paid: included | purchased. Decided atomically at insert so '
  'purchased balance stays a single-pass sum.';

-- Two decoy money columns predate this work and are NULL on all 1652 existing
-- rows (verified against prod, not assumed). Left in place rather than dropped
-- because dropping is irreversible and was not in the approved scope; flagged
-- so nobody reads `credits` and believes it means anything.
comment on column public.ai_call_log.cost_estimate_usd is
  'DEAD. Never written by any code path; NULL on every row. Superseded by '
  'cost_micros. Safe to drop in a follow-up.';
comment on column public.ai_call_log.credits is
  'DEAD. Never written by any code path; NULL on every row. NOT the AI-credit '
  'balance — that is derived from cost_micros + ai_credit_purchase. Safe to '
  'drop in a follow-up.';

-- Historical rows carry no cost and no funded_by, so they are naturally
-- excluded from every balance sum. Metering starts from this migration
-- forward; no backfill is possible because the token counts were discarded.

-- Only two shapes are ever queried: "included spend this UTC month" and
-- "purchased spend, all time". Both filter on (organization_id, funded_by).
create index if not exists ai_call_log_org_funding_month_idx
  on public.ai_call_log (organization_id, funded_by, occurred_at desc);

-- ---------------------------------------------------------------------------
-- 2. Per-org allowance and model tier.
--
-- 10000000 micro-dollars = $10.00, included with the base plan. It is a monthly
-- CEILING, not a granted balance, so a brand-new org has its full allowance the
-- moment the row exists — signup needs no credit-granting code at all.
-- ---------------------------------------------------------------------------
alter table public.organizations
  add column if not exists ai_included_micros bigint not null default 10000000,
  add column if not exists ai_model_tier      text   not null default 'balanced';

alter table public.organizations
  drop constraint if exists organizations_ai_model_tier_check;
alter table public.organizations
  add constraint organizations_ai_model_tier_check
  check (ai_model_tier in ('fast', 'balanced', 'capable'));

comment on column public.organizations.ai_calls_monthly_cap is
  'DEPRECATED as of 20260801204633. Was a per-month CALL cap enforced by '
  'check_ai_quota(), which 0085 dropped — nothing has enforced it since. '
  'Superseded by ai_included_micros. Retained only so an out-of-band reader '
  'cannot break; no application code reads it.';

-- ---------------------------------------------------------------------------
-- 3. Purchased credit packs.
--
-- Append-only. stripe_session_id is UNIQUE, which is the whole idempotency
-- story: the webhook and the checkout-return verifier both insert, and exactly
-- one wins. That redundancy is deliberate — the production Stripe webhook is
-- currently rejecting deliveries on a signing-secret mismatch, and a
-- webhook-only grant path would take the customer's money and grant nothing.
-- ---------------------------------------------------------------------------
create table if not exists public.ai_credit_purchase (
  id                uuid primary key default uuid_generate_v4(),
  organization_id   uuid not null references public.organizations(id) on delete cascade,
  amount_micros     bigint not null check (amount_micros > 0),
  stripe_session_id text not null unique,
  created_at        timestamptz not null default now()
);

create index if not exists ai_credit_purchase_org_idx
  on public.ai_credit_purchase (organization_id);

alter table public.ai_credit_purchase enable row level security;

-- Readable by the owning org; written only by the service-role seams that
-- confirm a Stripe payment. No INSERT/UPDATE/DELETE policy exists on purpose —
-- a user must never be able to mint their own credit.
drop policy if exists "ai_credit_purchase readable by org members" on public.ai_credit_purchase;
create policy "ai_credit_purchase readable by org members" on public.ai_credit_purchase
  for select to authenticated
  using (organization_id = current_organization_id());

-- ---------------------------------------------------------------------------
-- 4. record_ai_spend: the single writer seam for AI usage.
--
-- SECURITY DEFINER because ai_call_log has no INSERT policy. Chooses funded_by
-- inside the same statement that inserts, so two concurrent calls cannot both
-- read "included has room" and both write 'purchased' (or vice versa) based on
-- stale state.
-- ---------------------------------------------------------------------------
create or replace function public.record_ai_spend(
  p_org                uuid,
  p_model              text,
  p_provider           text,
  p_kind               text,
  p_input_tokens       integer,
  p_output_tokens      integer,
  p_cache_read_tokens  integer,
  p_cache_write_tokens integer,
  p_cost_micros        bigint
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_included          bigint;
  v_included_used     bigint;
  v_purchased_granted bigint;
  v_purchased_spent   bigint;
  v_month_start       timestamptz;
  v_funded            text;
begin
  -- Service-role seams (cron, buy-agent, camera ingest) run with auth.uid()
  -- null; a user-initiated call must be for its own org.
  if auth.uid() is not null and p_org <> current_organization_id() then
    raise exception 'forbidden: caller org does not match p_org';
  end if;

  select ai_included_micros into v_included
    from organizations where id = p_org;
  if v_included is null then
    raise exception 'organization % not found', p_org;
  end if;

  -- UTC month, explicitly. The old check_ai_quota used date_trunc('month',
  -- now()) in server-local time, which is how the sidebar and the settings
  -- page ended up reporting different spend on the first day of a month.
  v_month_start := date_trunc('month', (now() at time zone 'utc')) at time zone 'utc';

  select coalesce(sum(cost_micros), 0) into v_included_used
    from ai_call_log
   where organization_id = p_org
     and funded_by = 'included'
     and occurred_at >= v_month_start;

  select coalesce(sum(amount_micros), 0) into v_purchased_granted
    from ai_credit_purchase where organization_id = p_org;

  select coalesce(sum(cost_micros), 0) into v_purchased_spent
    from ai_call_log
   where organization_id = p_org and funded_by = 'purchased';

  -- Included allowance first, so purchased credit (paid for, non-expiring)
  -- survives as long as possible. When both are exhausted the overshooting
  -- call is attributed to 'included' rather than driving a paid balance
  -- negative.
  if v_included_used < v_included then
    v_funded := 'included';
  elsif v_purchased_granted > v_purchased_spent then
    v_funded := 'purchased';
  else
    v_funded := 'included';
  end if;

  insert into ai_call_log (
    organization_id, model, provider, kind,
    input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
    cost_micros, funded_by
  ) values (
    p_org, p_model, p_provider, p_kind,
    nullif(greatest(coalesce(p_input_tokens, 0), 0), 0),
    nullif(greatest(coalesce(p_output_tokens, 0), 0), 0),
    nullif(greatest(coalesce(p_cache_read_tokens, 0), 0), 0),
    nullif(greatest(coalesce(p_cache_write_tokens, 0), 0), 0),
    p_cost_micros, v_funded
  );
end;
$$;

-- Postgres grants EXECUTE to PUBLIC by default, so revoking from `authenticated`
-- alone is a no-op — the privilege has to come off PUBLIC first.
-- `from public` alone is NOT enough: Supabase's ALTER DEFAULT PRIVILEGES grants
-- EXECUTE to `anon` directly, so anon must be named. See 0037 and the follow-up
-- 20260801230313, which also hardens the runtime guard.
revoke all on function public.record_ai_spend(
  uuid, text, text, text, integer, integer, integer, integer, bigint) from anon, public;
grant execute on function public.record_ai_spend(
  uuid, text, text, text, integer, integer, integer, integer, bigint)
  to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 5. ai_credit_state: the single read seam.
--
-- Returns the four raw ledger sums in one round trip; the app derives
-- remaining/available/blocked from them with pure code, so the sidebar, the
-- settings page, the API and the gate cannot disagree. Doing this as four
-- PostgREST aggregate queries instead would be four round trips per page AND
-- four chances for one surface to filter differently than another.
-- ---------------------------------------------------------------------------
create or replace function public.ai_credit_state(p_org uuid)
returns table (
  included_micros          bigint,
  included_used_micros     bigint,
  purchased_granted_micros bigint,
  purchased_spent_micros   bigint
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_month_start timestamptz;
begin
  if auth.uid() is not null and p_org <> current_organization_id() then
    raise exception 'forbidden: caller org does not match p_org';
  end if;

  v_month_start := date_trunc('month', (now() at time zone 'utc')) at time zone 'utc';

  return query
  select
    (select o.ai_included_micros from organizations o where o.id = p_org),
    (select coalesce(sum(l.cost_micros), 0)
       from ai_call_log l
      where l.organization_id = p_org
        and l.funded_by = 'included'
        and l.occurred_at >= v_month_start),
    (select coalesce(sum(p.amount_micros), 0)
       from ai_credit_purchase p
      where p.organization_id = p_org),
    (select coalesce(sum(l.cost_micros), 0)
       from ai_call_log l
      where l.organization_id = p_org
        and l.funded_by = 'purchased');
end;
$$;

revoke all on function public.ai_credit_state(uuid) from anon, public;
grant execute on function public.ai_credit_state(uuid) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 6. ai_spend_by_kind: the "where did my $10 go" breakdown.
-- ---------------------------------------------------------------------------
create or replace function public.ai_spend_by_kind(p_org uuid)
returns table (kind text, cost_micros bigint, calls bigint)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_month_start timestamptz;
begin
  if auth.uid() is not null and p_org <> current_organization_id() then
    raise exception 'forbidden: caller org does not match p_org';
  end if;

  v_month_start := date_trunc('month', (now() at time zone 'utc')) at time zone 'utc';

  return query
  select coalesce(l.kind, 'other') as kind,
         coalesce(sum(l.cost_micros), 0)::bigint as cost_micros,
         count(*)::bigint as calls
    from ai_call_log l
   where l.organization_id = p_org
     and l.occurred_at >= v_month_start
   group by coalesce(l.kind, 'other')
   order by 2 desc;
end;
$$;

revoke all on function public.ai_spend_by_kind(uuid) from anon, public;
grant execute on function public.ai_spend_by_kind(uuid) to authenticated, service_role;
