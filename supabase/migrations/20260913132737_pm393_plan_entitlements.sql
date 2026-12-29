-- PM-393: organization plans, never a building-count multiplier.
-- Deployment: apply together with the Starter/Pro release. This rewrites the
-- small tenant table under a short lock; no camera configuration is deleted.
-- Legacy enum values were not paid-plan entitlements: all migrate to Starter.
-- Reversal: restore plan_t and defaults, then remove these guards/columns. The
-- old dormant subscriptions.camera_count is removed (all values were unused).
begin;
set local lock_timeout = '10s';

alter table public.organizations alter column plan drop default;
alter table public.organizations alter column plan type text using 'starter'::text;
alter table public.organizations alter column plan set default 'starter';
alter table public.organizations add constraint organizations_plan_check
  check (plan in ('starter', 'pro'));
alter table public.organizations add column paid_camera_count integer not null default 0
  check (paid_camera_count >= 0 and (plan = 'pro' or paid_camera_count = 0));
update public.organizations set ai_included_micros = 10000000;
alter table public.subscriptions drop column camera_count;
drop type public.plan_t;

-- A paused assigned camera still occupies its slot. Discovery alone does not.
-- Locking the tenant serializes activations across different camera rows.
create function public.guard_camera_plan_capacity() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_plan text; v_extra integer; v_used integer;
begin
  if tg_op = 'UPDATE' and new.organization_id is distinct from old.organization_id then
    raise exception 'forbidden: camera organization cannot change';
  end if;
  if new.room_id is null and new.status <> 'active' then return new; end if;
  if tg_op = 'UPDATE' and new.room_id is not distinct from old.room_id
    and (new.status = old.status or new.status <> 'active') then
    return new;
  end if;
  select plan, paid_camera_count into v_plan, v_extra from public.organizations
    where id = new.organization_id for update;
  if v_plan is distinct from 'pro' then
    raise exception 'forbidden: cameras are included with Pro. Choose Pro in Settings > Billing';
  end if;
  select count(*) into v_used from public.cameras
    where organization_id = new.organization_id and id <> new.id
      and (room_id is not null or status = 'active');
  if v_used >= 1 + v_extra then
    raise exception 'conflict: camera allowance reached. Add a camera in Settings > Billing or disconnect an existing camera';
  end if;
  return new;
end $$;
revoke all on function public.guard_camera_plan_capacity() from public, anon, authenticated;
create trigger guard_camera_plan_capacity before insert or update of room_id, status, organization_id
  on public.cameras for each row execute function public.guard_camera_plan_capacity();

create function public.guard_billing_plan_entitlements() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_capacity integer; v_used integer;
begin
  new.ai_included_micros := case when new.plan = 'pro' then 30000000 else 10000000 end;
  if tg_op = 'INSERT' then return new; end if;
  if new.plan is not distinct from old.plan
     and new.paid_camera_count is not distinct from old.paid_camera_count then return new; end if;
  v_capacity := case when new.plan = 'pro' then 1 + new.paid_camera_count else 0 end;
  select count(*) into v_used from public.cameras where organization_id = new.id
    and (room_id is not null or status = 'active');
  if v_used > v_capacity and coalesce(current_setting('procuremate.billing_force_sync', true), '') <> '1' then
    raise exception 'conflict: disconnect cameras above the new allowance before changing your plan';
  end if;
  return new;
end $$;
revoke all on function public.guard_billing_plan_entitlements() from public, anon, authenticated;
create trigger guard_billing_plan_entitlements before insert or update of plan, paid_camera_count, ai_included_micros
  on public.organizations for each row execute function public.guard_billing_plan_entitlements();

create function public.sync_billing_entitlements(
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
  update public.organizations set plan = p_plan, paid_camera_count = p_extra_cameras,
    ai_included_micros = case when p_plan = 'pro' then 30000000 else 10000000 end
    where id = p_organization_id;
  perform set_config('procuremate.billing_force_sync', '', true);
end $$;
revoke all on function public.sync_billing_entitlements(uuid, text, integer, boolean)
  from public, anon, authenticated;
grant execute on function public.sync_billing_entitlements(uuid, text, integer, boolean) to service_role;

comment on column public.organizations.paid_camera_count is
  'Explicitly purchased extra cameras. Pro includes one; Starter includes none. Never derived from buildings or discoveries.';
notify pgrst, 'reload schema';
commit;
