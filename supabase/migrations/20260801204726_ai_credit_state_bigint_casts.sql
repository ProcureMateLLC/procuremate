-- 20260801204726_ai_credit_state_bigint_casts.sql
--
-- Fixes ai_credit_state, which failed at runtime on every call:
--
--   ERROR 42804: structure of query does not match function result type
--   DETAIL: Returned type numeric does not match expected type bigint in column 2
--
-- `sum(bigint)` returns NUMERIC in Postgres, not bigint, so the RETURN QUERY
-- did not match the declared OUT columns. Caught by a smoke test against the
-- real database immediately after applying 20260801204633; it would otherwise
-- have thrown on the first page load that read a credit balance.
--
-- Cast explicitly rather than widening the OUT columns to numeric: the whole
-- money model is integer micro-dollars, and a numeric column would silently
-- admit a fractional value.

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

revoke all on function public.ai_credit_state(uuid) from public;
grant execute on function public.ai_credit_state(uuid) to authenticated, service_role;
