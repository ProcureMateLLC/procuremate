-- What a camera Helper last said about itself on its heartbeat: whether it is
-- reading what its cameras see, why not (the sentence its Desktop window shows)
-- and how many results it holds because the cloud refused them. Until now these
-- were only logged, so a camera whose Helper could not read still showed
-- "Watching" (audit 2026-10-18). Current state only (decision X-4): loss and
-- question history belongs to the hourly health tables, not this row.
--
-- One row per Helper, written only by `/api/agent/heartbeat` with the service
-- role; org members can read their own org's rows. (Org members cannot update
-- `agents` either: its update policy was dropped at 20260731171849:141.)
--
-- Reversible: yes. `drop table public.agent_health;` (nothing depends on it).
-- Live-table safe: creates a new table only.

create table public.agent_health (
  agent_id uuid primary key
    references public.agents(id) on delete cascade,
  organization_id uuid not null
    references public.organizations(id) on delete cascade,
  reported_at timestamptz not null,
  -- Null: a Helper too old to say.
  recognition_ready boolean,
  recognition_fault text
    check (recognition_fault is null or char_length(recognition_fault) between 1 and 300),
  -- {code: rows parked now}, a gauge.
  parked_results jsonb not null default '{}'::jsonb
    check (jsonb_typeof(parked_results) = 'object'),
  constraint agent_health_ready_has_no_fault
    check (recognition_ready is not true or recognition_fault is null)
);

comment on table public.agent_health is
  'Latest heartbeat self-report per camera Helper: recognition readiness, its reason, and parked results. Current state only. Written by the heartbeat route (service role) only.';

create index if not exists agent_health_organization_id_idx
  on public.agent_health (organization_id);

alter table public.agent_health enable row level security;

create policy agent_health_select on public.agent_health
  for select to authenticated
  using (organization_id = current_organization_id());

-- Read-only for org members; no Data API writes. Revoke explicitly so legacy
-- auto-grant defaults cannot widen it.
revoke all on table public.agent_health from public, anon, authenticated, service_role;
grant select on table public.agent_health to authenticated;
grant select, insert, update, delete on table public.agent_health to service_role;
