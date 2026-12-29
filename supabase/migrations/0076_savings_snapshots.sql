-- =============================================================================
-- Available-savings snapshot trend (Snapshot Trend Spec, 2026-06-07).
--
-- The org's total AVAILABLE savings opportunity is computed live (sum of active
-- savings recs) and never stored, so it can't be reconstructed historically.
-- This table captures it weekly (one row per org per day, via the
-- /api/cron/savings-snapshot cron) so Mate can show a trend over time.
--
-- RLS: authenticated may SELECT their own org's snapshots. Only the service-role
-- cron writes — no insert/update/delete policy for `authenticated`.
-- =============================================================================
create table savings_snapshots (
  id uuid primary key default uuid_generate_v4(),
  organization_id uuid not null references organizations(id) on delete cascade,
  captured_on date not null default current_date,
  total_available_savings numeric not null default 0,
  rec_count integer not null default 0,
  created_at timestamptz not null default now(),
  unique (organization_id, captured_on)
);
-- The unique(organization_id, captured_on) constraint's implicit index already
-- covers the cron/trend access pattern (eq organization_id, order by captured_on),
-- so no separate index is needed.

alter table savings_snapshots enable row level security;

create policy "savings_snapshots_select" on savings_snapshots for select to authenticated
  using (organization_id = current_organization_id());
