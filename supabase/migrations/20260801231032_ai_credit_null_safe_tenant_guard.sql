-- 20260801231032_ai_credit_null_safe_tenant_guard.sql
--
-- Follow-up to 20260801230313, which closed the anon path but not the general
-- one. That guard was:
--
--   if auth.role() = 'anon' then raise; end if;
--   if auth.uid() is not null and p_org <> current_organization_id() then raise;
--
-- current_organization_id() returns NULL whenever the caller's users row has
-- removed_at set or their org has deleted_at set (see 0045). For such a JWT the
-- role is 'authenticated' (so the anon check passes), auth.uid() is non-null,
-- and `p_org <> NULL` evaluates to NULL — so the AND is NULL, the IF never
-- fires, and NO tenant check runs. A soft-removed ex-employee holding a valid
-- token could read any org's AI spend and write arbitrary spend against it.
--
-- Extends the NULL-safe tenant-match idiom from 0093/0095. Those write the role
-- half as plain `auth.role() <> 'service_role'` (NULL for a raw no-JWT
-- connection, so it too could slip through); this makes BOTH halves NULL-safe:
--   auth.role() is distinct from 'service_role'
--   and p_org is distinct from current_organization_id()
-- so service-role is tested positively (not inferred from a null auth.uid()) and
-- a no-JWT connection is denied rather than waved through.
--
-- Also drops the `authenticated` EXECUTE grant on record_ai_spend: every real
-- caller goes through createServiceRoleClient() (lib/ai-credit/record.ts) and
-- AiMeter.sb is typed as a service client, so a user-reachable ledger writer is
-- needless attack surface. The read RPCs keep `authenticated` — pages call them
-- with the user's own client.
--
-- Note: a raw postgres connection with no JWT is now also denied (auth.role()
-- is NULL). That is not a production path; superusers can set the claim.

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
  if auth.role() is distinct from 'service_role'
     and p_org is distinct from current_organization_id() then
    raise exception 'forbidden: caller may not read AI credit for this organization';
  end if;

  v_month_start := date_trunc('month', (now() at time zone 'utc')) at time zone 'utc';

  return query
  select
    (select o.ai_included_micros from organizations o where o.id = p_org)::bigint,
    (select coalesce(sum(l.cost_micros), 0)
       from ai_call_log l
      where l.organization_id = p_org
        and l.funded_by = 'included'
        and l.occurred_at >= v_month_start)::bigint,
    (select coalesce(sum(p.amount_micros), 0)
       from ai_credit_purchase p
      where p.organization_id = p_org)::bigint,
    (select coalesce(sum(l.cost_micros), 0)
       from ai_call_log l
      where l.organization_id = p_org
        and l.funded_by = 'purchased')::bigint;
end;
$$;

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
  if auth.role() is distinct from 'service_role'
     and p_org is distinct from current_organization_id() then
    raise exception 'forbidden: caller may not read AI credit for this organization';
  end if;

  v_month_start := date_trunc('month', (now() at time zone 'utc')) at time zone 'utc';

  return query
  select coalesce(l.kind, 'other')::text,
         coalesce(sum(l.cost_micros), 0)::bigint,
         count(*)::bigint
    from ai_call_log l
   where l.organization_id = p_org
     and l.occurred_at >= v_month_start
   group by coalesce(l.kind, 'other')
   order by 2 desc;
end;
$$;

create or replace function public.record_ai_spend(
  p_org                uuid,
  p_model              text,
  p_provider           text,
  p_kind               text,
  p_input_tokens       integer,
  p_output_tokens      integer,
  p_cache_read_tokens  integer,
  p_cache_write_tokens integer,
  p_cost_micros        bigint default null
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
  if auth.role() is distinct from 'service_role'
     and p_org is distinct from current_organization_id() then
    raise exception 'forbidden: caller may not record AI spend for this organization';
  end if;

  -- Defense in depth alongside the ai_call_log CHECK: a negative cost would
  -- REDUCE the month's sum, i.e. credit the org — spend that pays for itself.
  if p_cost_micros is not null and p_cost_micros < 0 then
    raise exception 'invalid: cost_micros may not be negative';
  end if;

  select ai_included_micros into v_included from organizations where id = p_org;
  if v_included is null then
    raise exception 'organization % not found', p_org;
  end if;

  v_month_start := date_trunc('month', (now() at time zone 'utc')) at time zone 'utc';

  select coalesce(sum(cost_micros), 0) into v_included_used
    from ai_call_log
   where organization_id = p_org and funded_by = 'included' and occurred_at >= v_month_start;

  select coalesce(sum(amount_micros), 0) into v_purchased_granted
    from ai_credit_purchase where organization_id = p_org;

  select coalesce(sum(cost_micros), 0) into v_purchased_spent
    from ai_call_log where organization_id = p_org and funded_by = 'purchased';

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

-- Must come AFTER the CREATE OR REPLACE calls above, which reset the ACLs.
revoke execute on function public.record_ai_spend(
  uuid, text, text, text, integer, integer, integer, integer, bigint) from anon, authenticated, public;
revoke execute on function public.ai_credit_state(uuid)   from anon, public;
revoke execute on function public.ai_spend_by_kind(uuid)  from anon, public;

grant execute on function public.record_ai_spend(
  uuid, text, text, text, integer, integer, integer, integer, bigint)
  to service_role;
grant execute on function public.ai_credit_state(uuid)  to authenticated, service_role;
grant execute on function public.ai_spend_by_kind(uuid) to authenticated, service_role;
