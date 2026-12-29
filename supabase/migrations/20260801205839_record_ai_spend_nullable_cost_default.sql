-- 20260801205839_record_ai_spend_nullable_cost_default.sql
--
-- p_cost_micros is genuinely nullable (an unpriced model records tokens with no
-- cost), but Postgres function parameters carry no nullability information, so
-- the TypeScript generator emitted `p_cost_micros: number` and the caller could
-- not pass null without defeating the type system.
--
-- A DEFAULT makes the generator emit it as optional, so "we don't know what
-- this cost" is expressed by omitting the argument. Same runtime behavior,
-- honestly typed.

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

revoke all on function public.record_ai_spend(
  uuid, text, text, text, integer, integer, integer, integer, bigint) from public;
grant execute on function public.record_ai_spend(
  uuid, text, text, text, integer, integer, integer, integer, bigint)
  to authenticated, service_role;
