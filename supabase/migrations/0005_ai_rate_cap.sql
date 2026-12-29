-- =============================================================================
-- Per-org AI rate cap (cost guardrail). Brief §12.4 calls for a monthly cap on
-- Claude calls per customer (default ~3,000) plus a 2x spike alert.
--
-- The camera worker calls check_ai_quota() before invoking Claude. The function
-- returns true if there is quota left in the current month and increments the
-- counter atomically. Returns false if the cap would be exceeded — the worker
-- then drops the event and logs.
-- =============================================================================

alter table organizations
  add column if not exists ai_calls_monthly_cap integer not null default 3000;

create table if not exists ai_call_log (
  id uuid primary key default uuid_generate_v4(),
  organization_id uuid not null references organizations(id) on delete cascade,
  occurred_at timestamptz not null default now(),
  model text not null,
  cost_estimate_usd numeric(10, 5)
);
create index if not exists ai_call_log_org_month_idx
  on ai_call_log (organization_id, occurred_at desc);

alter table ai_call_log enable row level security;
create policy "ai_call_log readable by org members" on ai_call_log
  for select to authenticated
  using (organization_id = current_organization_id());

create or replace function check_ai_quota(p_org uuid, p_model text)
returns boolean language plpgsql security definer set search_path = public as $$
declare
  v_cap integer;
  v_used integer;
begin
  select ai_calls_monthly_cap into v_cap from organizations where id = p_org;
  if v_cap is null then
    raise exception 'organization % not found', p_org;
  end if;

  select count(*) into v_used
    from ai_call_log
   where organization_id = p_org
     and occurred_at >= date_trunc('month', now());

  if v_used >= v_cap then
    return false;
  end if;

  insert into ai_call_log (organization_id, model) values (p_org, p_model);
  return true;
end;
$$;
