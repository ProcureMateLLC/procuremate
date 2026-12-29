-- WS8-H6: allow the main-only fleet preflight to read version/liveness metadata.
-- The role intentionally remains NOLOGIN. Credential provisioning is a separate,
-- private operator step after the effective privilege and RLS checks pass.
-- No customer rows, existing API grants, or existing policies are changed.
-- Reversible: disable login/remove the GitHub secret first; a reviewed forward
-- anti-migration drops this policy, revokes these grants, then drops this role.
-- Live-table safety: grants and a SELECT policy only; no table rewrite/backfill.

begin;

-- Fail on an existing name rather than alter an unknown role or credential.
create role pm_fleet_preflight
  nologin noinherit nosuperuser nocreatedb nocreaterole
  noreplication nobypassrls connection limit 2;

grant connect on database postgres to pm_fleet_preflight;
grant usage on schema public to pm_fleet_preflight;
grant select (agent_version, last_heartbeat_at, status)
  on public.agents to pm_fleet_preflight;

create policy agents_fleet_preflight_read
  on public.agents for select to pm_fleet_preflight
  using (
    status in ('online', 'offline')
    and last_heartbeat_at > now() - interval '30 days'
  );

-- These defaults bound mistakes; column grants and RLS enforce authorization.
-- NOINHERIT does not remove PUBLIC grants. Review effective privileges before
-- enabling login, including reachable SECURITY DEFINER functions.
alter role pm_fleet_preflight set statement_timeout = '30s';
alter role pm_fleet_preflight set lock_timeout = '5s';
alter role pm_fleet_preflight set idle_in_transaction_session_timeout = '30s';
alter role pm_fleet_preflight set default_transaction_read_only = on;
alter role pm_fleet_preflight set search_path = pg_catalog, public;

commit;
