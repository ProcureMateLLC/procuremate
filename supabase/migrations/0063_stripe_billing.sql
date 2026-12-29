-- =============================================================================
-- 0061_stripe_billing
--
-- Adds Stripe billing schema for seat-based subscription pricing.
-- Pricing model: $150/mo per location + $15/mo per extra user (first user
-- included). 30-day no-card trial starts on org creation; workspace is locked
-- after trial expiry until a payment method is added.
--
-- Changes:
--   - organizations: add stripe_customer_id, trial_started_at, trial_ends_at,
--     billing_status with a 5-state check constraint.
--   - subscriptions table: one row per active Stripe subscription per org.
--   - stripe_events table: webhook idempotency log (service-role only).
--   - RLS: owner-only read on subscriptions, no public policy on stripe_events.
--   - active_user_count(org_id) helper function for seat-billing logic.
-- =============================================================================

-- Add Stripe identifiers + trial tracking to organizations.
alter table organizations
  add column if not exists stripe_customer_id text unique,
  add column if not exists trial_started_at timestamptz not null default now(),
  add column if not exists trial_ends_at timestamptz not null
    default (now() + interval '30 days'),
  add column if not exists billing_status text not null
    default 'trialing'
    check (billing_status in ('trialing', 'active', 'past_due', 'canceled', 'locked'));

create index if not exists organizations_trial_ends_at_idx
  on organizations(trial_ends_at) where billing_status = 'trialing';

-- Subscriptions table — one row per Stripe subscription per org.
create table if not exists subscriptions (
  id uuid primary key default uuid_generate_v4(),
  organization_id uuid not null references organizations(id) on delete cascade,
  stripe_subscription_id text not null unique,
  status text not null,  -- mirrors Stripe: trialing|active|past_due|canceled|incomplete
  current_period_start timestamptz,
  current_period_end timestamptz,
  cancel_at_period_end boolean not null default false,
  location_count integer not null default 1,
  seat_count integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists subscriptions_org_idx on subscriptions(organization_id);

-- Webhook idempotency: never process the same Stripe event twice.
create table if not exists stripe_events (
  id text primary key,            -- evt_ id from Stripe
  type text not null,
  received_at timestamptz not null default now(),
  processed_at timestamptz
);

-- RLS — owner-only read on subscriptions, no client writes (webhook + service role only).
alter table subscriptions enable row level security;
drop policy if exists "subscriptions_read_own" on subscriptions;
create policy "subscriptions_read_own" on subscriptions for select
  using (organization_id = (select organization_id from users where id = auth.uid()));

alter table stripe_events enable row level security;
-- No public policy — only service role accesses stripe_events.

-- Helper: count active users in an org (used by seat-billing logic).
create or replace function active_user_count(p_org uuid)
returns integer
language sql stable as $$
  select count(*)::int from users where organization_id = p_org and removed_at is null;
$$;

comment on column organizations.billing_status is
  'Synced from Stripe webhook. locked = trial expired with no card.';
