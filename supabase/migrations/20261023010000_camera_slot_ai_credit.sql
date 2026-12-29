-- WS9-T7: Starter $10 / Pro $90 plan level, plus $60 per paid extra camera.
-- Pro's included slot needs no invoice; selected extras are not payment evidence.
-- the team's 2026-10-20 12:13 EDT decision: an unexpired trial receives one slot
-- (Starter $70 / Pro $90), with or without a card. Extra slots require a paid
-- invoice. Mid-period decreases retain paid credit until renewal.
-- Calendar-month usage accounting and purchased top-ups remain unchanged.
-- Reversal: restore the previous credit RPCs/trigger via a forward migration;
-- do not erase the paid invoice evidence or historical spend.
begin;
set local lock_timeout = '10s';

alter table public.organizations
  add column ai_credit_paid_plan text,
  add column ai_credit_paid_extra_cameras integer,
  add column ai_credit_paid_period_start timestamptz,
  add column ai_credit_paid_period_end timestamptz,
  add column ai_credit_paid_invoice_id text,
  add column ai_credit_paid_subscription_id text,
  add constraint organizations_paid_camera_credit_check check (
    (ai_credit_paid_plan is null and ai_credit_paid_extra_cameras is null
      and ai_credit_paid_period_start is null and ai_credit_paid_period_end is null
      and ai_credit_paid_invoice_id is null and ai_credit_paid_subscription_id is null)
    or (ai_credit_paid_plan in ('starter', 'pro') and ai_credit_paid_plan is not null
      and ai_credit_paid_extra_cameras is not null
      and ai_credit_paid_extra_cameras between 0 and 999
      and (ai_credit_paid_plan = 'pro' or ai_credit_paid_extra_cameras = 0)
      and ai_credit_paid_period_start is not null and ai_credit_paid_period_end is not null
      and ai_credit_paid_period_end > ai_credit_paid_period_start
      and ai_credit_paid_invoice_id is not null and ai_credit_paid_invoice_id <> ''
      and ai_credit_paid_subscription_id is not null and ai_credit_paid_subscription_id <> '')
  );
comment on column public.organizations.ai_credit_paid_extra_cameras is
  'Paid recurring invoice quantity, not the currently selected paid_camera_count. Retained through the invoiced period; decreases at renewal.';
comment on column public.organizations.paid_camera_count is
  'Selected Stripe extra-camera quantity for capacity and the next invoice. Not evidence that those slots have been paid.';

-- One calculation for the compatibility column, reads and spend attribution.
-- In particular, the clock can expire a trial without an organization UPDATE.
create function public.camera_ai_included_micros(p_organization public.organizations)
returns bigint language sql stable set search_path = '' as $$
  select case
    when coalesce(p_organization.billing_status = 'trialing'
      and p_organization.trial_ends_at > now(), false)
      then (case when p_organization.plan = 'pro' then 30000000 else 10000000 end)::bigint + 60000000
    else greatest(
      case when p_organization.plan = 'pro' then 90000000 else 10000000 end::bigint,
      case when p_organization.ai_credit_paid_period_start <= now()
        and (p_organization.ai_credit_paid_period_end > now()
          -- Renewal grace: Stripe starts the new period before it finalizes and
          -- charges the renewal invoice (about an hour, longer with retries or
          -- 3-D Secure), and new evidence arrives only on invoice.paid. Keep the
          -- last paid evidence for 72 hours so paid extras do not lapse in that
          -- window. A cancelled or locked workspace gets no grace.
          or (p_organization.ai_credit_paid_period_end + interval '72 hours' > now()
            and p_organization.billing_status in ('active', 'past_due')))
        then case when p_organization.ai_credit_paid_plan = 'pro'
          then 30000000::bigint + (1 + p_organization.ai_credit_paid_extra_cameras)::bigint * 60000000
          else 10000000::bigint end
        else 0::bigint end
    )
  end
$$;
revoke all on function public.camera_ai_included_micros(public.organizations)
  from public, anon, authenticated, service_role;

create or replace function public.guard_billing_plan_entitlements() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_trial boolean; v_capacity integer; v_used integer;
begin
  new.ai_included_micros := public.camera_ai_included_micros(new);
  if tg_op = 'INSERT' then return new; end if;
  if new.plan is not distinct from old.plan
     and new.paid_camera_count is not distinct from old.paid_camera_count then return new; end if;
  v_trial := coalesce(new.billing_status = 'trialing' and new.trial_ends_at > now(), false);
  v_capacity := case
    when new.plan = 'pro' and (not v_trial or new.has_payment_method) then 1 + new.paid_camera_count
    when v_trial then 1 else 0 end;
  select count(*) into v_used from public.cameras where organization_id = new.id
    and connection_type not in ('webcam','phone')
    and (room_id is not null or status = 'active');
  if v_used > v_capacity and coalesce(current_setting('procuremate.billing_force_sync', true), '') <> '1' then
    raise exception 'conflict: disconnect cameras above the new allowance before changing your plan';
  end if;
  return new;
end $$;
revoke all on function public.guard_billing_plan_entitlements() from public, anon, authenticated;

create or replace function public.sync_billing_entitlements(
  p_organization_id uuid, p_plan text, p_extra_cameras integer, p_force boolean default false
) returns void language plpgsql security definer set search_path = '' as $$
begin
  if p_plan is null or p_plan not in ('starter', 'pro') or p_extra_cameras is null
    or p_extra_cameras < 0 or (p_plan = 'starter' and p_extra_cameras <> 0) then
    raise exception 'invalid: unsupported billing plan or camera allowance';
  end if;
  perform 1 from public.organizations where id = p_organization_id for update;
  if not found then raise exception 'not found: organization'; end if;
  -- Stripe cancellations must be reflected even when cameras remain configured.
  -- The monitoring/result gates pause service until the allowance is reconciled.
  perform set_config('procuremate.billing_force_sync', case when p_force then '1' else '' end, true);
  update public.organizations set plan = p_plan, paid_camera_count = p_extra_cameras
    where id = p_organization_id;
  perform set_config('procuremate.billing_force_sync', '', true);
end $$;
revoke all on function public.sync_billing_entitlements(uuid, text, integer, boolean)
  from public, anon, authenticated;
grant execute on function public.sync_billing_entitlements(uuid, text, integer, boolean) to service_role;

drop trigger guard_billing_plan_entitlements on public.organizations;
create trigger guard_billing_plan_entitlements before insert or update of
  plan, paid_camera_count, ai_included_micros, billing_status, trial_ends_at, has_payment_method,
  ai_credit_paid_plan, ai_credit_paid_extra_cameras, ai_credit_paid_period_start,
  ai_credit_paid_period_end, ai_credit_paid_invoice_id, ai_credit_paid_subscription_id
  on public.organizations for each row execute function public.guard_billing_plan_entitlements();

-- Only the trusted paid-invoice writer may record evidence. Lock the tenant so
-- duplicate/out-of-order invoice deliveries cannot retract already paid credit.
create function public.sync_paid_camera_credit(
  p_organization_id uuid, p_subscription_id text, p_invoice_id text,
  p_plan text, p_extra_cameras integer, p_period_start timestamptz, p_period_end timestamptz
) returns void language plpgsql security definer set search_path = '' as $$
declare v_org public.organizations%rowtype; v_current bigint; v_incoming bigint;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'forbidden: only the paid invoice writer may synchronize camera credit';
  end if;
  if p_plan is null or p_plan not in ('starter', 'pro') or p_extra_cameras is null
    or p_extra_cameras not between 0 and 999 or (p_plan = 'starter' and p_extra_cameras <> 0)
    or coalesce(p_subscription_id, '') = '' or coalesce(p_invoice_id, '') = ''
    or p_period_start is null or p_period_end is null or p_period_end <= p_period_start then
    raise exception 'invalid: unsupported paid camera credit';
  end if;
  select * into v_org from public.organizations where id = p_organization_id for update;
  if not found then raise exception 'not found: organization'; end if;
  if p_period_start > now() or p_period_end <= now() then return; end if;
  if not exists (select 1 from public.subscriptions s
      where s.organization_id = p_organization_id and s.stripe_subscription_id = p_subscription_id
        and s.status = 'active' and s.current_period_start = p_period_start
        and s.current_period_end = p_period_end) then
    raise exception 'conflict: paid invoice does not match the current subscription period';
  end if;
  if v_org.ai_credit_paid_invoice_id = p_invoice_id then return; end if;
  if v_org.ai_credit_paid_period_start = p_period_start
    and v_org.ai_credit_paid_period_end = p_period_end then
    v_current := case when v_org.ai_credit_paid_plan = 'pro'
      then 30000000::bigint + (1 + v_org.ai_credit_paid_extra_cameras)::bigint * 60000000
      else 10000000::bigint end;
    v_incoming := case when p_plan = 'pro'
      then 30000000::bigint + (1 + p_extra_cameras)::bigint * 60000000 else 10000000::bigint end;
    if v_incoming <= v_current then return; end if;
  elsif v_org.ai_credit_paid_period_end is not null
    and p_period_start < v_org.ai_credit_paid_period_end then
    -- A partial overlap/old period is not a renewal. No quantity rollback or
    -- arbitrary extension of the existing paid allowance.
    return;
  end if;
  update public.organizations set
    ai_credit_paid_plan = p_plan, ai_credit_paid_extra_cameras = p_extra_cameras,
    ai_credit_paid_period_start = p_period_start, ai_credit_paid_period_end = p_period_end,
    ai_credit_paid_invoice_id = p_invoice_id, ai_credit_paid_subscription_id = p_subscription_id
    where id = p_organization_id;
end $$;
revoke all on function public.sync_paid_camera_credit(uuid, text, text, text, integer, timestamptz, timestamptz)
  from public, anon, authenticated;
grant execute on function public.sync_paid_camera_credit(uuid, text, text, text, integer, timestamptz, timestamptz)
  to service_role;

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
    (select public.camera_ai_included_micros(o) from organizations o where o.id = p_org)::bigint,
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

  select public.camera_ai_included_micros(o) into v_included from organizations o where o.id = p_org;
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

revoke execute on function public.record_ai_spend(
  uuid, text, text, text, integer, integer, integer, integer, bigint) from anon, authenticated, public;
revoke execute on function public.ai_credit_state(uuid) from anon, public;
grant execute on function public.record_ai_spend(
  uuid, text, text, text, integer, integer, integer, integer, bigint) to service_role;
grant execute on function public.ai_credit_state(uuid) to authenticated, service_role;

-- There is no reliable historical paid-camera quantity in the current mirror.
-- Do not turn today's selected quantity into an invented paid-invoice backfill.
-- The trigger immediately gives every existing Pro org its $90 plan level.
update public.organizations set ai_included_micros = 0;
notify pgrst, 'reload schema';
commit;
