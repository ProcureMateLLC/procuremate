-- 20260801230313_ai_credit_revoke_anon_and_harden_guard.sql
--
-- SECURITY FIX for the three RPCs first added in 20260801204633.
--
-- Two independent defects, either of which alone is exploitable:
--
-- 1. GRANT. 20260801204633 itself revoked EXECUTE `from anon, public` (the
--    correct repo pattern — see 0009, 0037). The exposure came from two LATER
--    migrations that re-created two of the three functions with
--    `create or replace` and then revoked only `from public`:
--       - 20260801204726 -> ai_credit_state
--       - 20260801205839 -> record_ai_spend
--    `revoke ... from public` does NOT touch the EXECUTE grant Supabase's
--    ALTER DEFAULT PRIVILEGES hands directly to `anon`; so to whatever extent a
--    replace re-armed that default grant, `anon` regained EXECUTE on those two.
--    (ai_spend_by_kind was never re-created after 204633, so it was only ever at
--    risk via defect 2.) This migration re-revokes `from anon, public` on all
--    three to be certain, regardless of the replace semantics.
--
-- 2. RUNTIME GUARD. The guard read:
--       if auth.uid() is not null and p_org <> current_organization_id()
--    For an anon caller auth.uid() is NULL, so the condition short-circuits to
--    false and NO check runs. 0037 notes its own gated RPCs "already deny anon
--    at runtime" — these did not, because of that leading conjunct.
--
-- Combined impact: an unauthenticated caller holding any organization UUID
-- could read that org's AI spend and, via record_ai_spend, write an arbitrary
-- cost_micros against it — exhausting its monthly credit and denying it all AI.
--
-- Fixed at BOTH layers so a future default-privilege grant cannot silently
-- re-open it. Verified against prod: anon denied by ACL and by guard;
-- service-role path unaffected.
--
-- NOTE: the revoke/grant block is repeated AFTER the function bodies. A
-- `create or replace` of an EXISTING function preserves its ACL, but a first
-- CREATE picks up the schema's default privileges — so re-issuing revoke/grant
-- after each body is the belt-and-suspenders that holds either way.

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
  if auth.role() = 'anon' then
    raise exception 'forbidden: unauthenticated callers may not read AI credit';
  end if;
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
  if auth.role() = 'anon' then
    raise exception 'forbidden: unauthenticated callers may not read AI credit';
  end if;
  if auth.uid() is not null and p_org <> current_organization_id() then
    raise exception 'forbidden: caller org does not match p_org';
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
  -- Anon must never write spend against an org: that alone would let an
  -- unauthenticated caller exhaust any org's credit.
  if auth.role() = 'anon' then
    raise exception 'forbidden: unauthenticated callers may not record AI spend';
  end if;
  if auth.uid() is not null and p_org <> current_organization_id() then
    raise exception 'forbidden: caller org does not match p_org';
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
  uuid, text, text, text, integer, integer, integer, integer, bigint) from anon, public;
revoke execute on function public.ai_credit_state(uuid)   from anon, public;
revoke execute on function public.ai_spend_by_kind(uuid)  from anon, public;

grant execute on function public.record_ai_spend(
  uuid, text, text, text, integer, integer, integer, integer, bigint)
  to authenticated, service_role;
grant execute on function public.ai_credit_state(uuid)  to authenticated, service_role;
grant execute on function public.ai_spend_by_kind(uuid) to authenticated, service_role;
