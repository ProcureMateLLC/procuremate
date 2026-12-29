-- Approved on 2026-10-19 (WS9-D1=a): retired webcam/phone
-- cameras hold no camera slot; connection type is immutable.
-- No data rewrite, no table rewrite, no new public API.
-- Reversal: restore both guard bodies from 20261019200000 in a forward
-- migration, and recreate the camera trigger for room_id, status and
-- organization_id only. Keep its card-aware trial and Helper 0.3.19 rules.
begin;
set local lock_timeout = '10s';

create or replace function public.guard_camera_plan_capacity() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_org public.organizations%rowtype; v_trial boolean; v_paid boolean; v_capacity integer;
  v_used integer; v_version text;
begin
  if tg_op = 'UPDATE' and new.organization_id is distinct from old.organization_id then
    raise exception 'forbidden: camera organization cannot change';
  end if;
  if tg_op = 'UPDATE' and new.connection_type is distinct from old.connection_type then
    raise exception 'forbidden: camera connection type cannot change';
  end if;
  if new.connection_type in ('webcam','phone') then return new; end if;
  if new.room_id is null and new.status <> 'active' then return new; end if;
  if tg_op = 'UPDATE' and new.room_id is not distinct from old.room_id
    and (new.status = old.status or new.status <> 'active') then return new; end if;
  select * into v_org from public.organizations where id = new.organization_id for update;
  v_trial := coalesce(v_org.billing_status = 'trialing' and v_org.trial_ends_at > now(), false);
  v_paid := v_org.plan = 'pro' and (not v_trial or v_org.has_payment_method);
  v_capacity := case when v_paid then 1 + v_org.paid_camera_count when v_trial then 1 else 0 end;
  if v_capacity = 0 then
    raise exception 'forbidden: camera access requires an unexpired trial or paid Pro subscription';
  end if;
  -- A camera allowed only by the trial needs the Helper that stops monitoring at
  -- the trial deadline even while offline (Release B, Helper 0.3.19). Pro
  -- workspaces keep their supported runtime and allowance.
  if not v_paid and new.connection_type = 'rtsp' then
    select agent_version into v_version from public.agents
      where id = new.agent_ref and organization_id = new.organization_id;
    if v_version is null or v_version !~ '^[0-9]+[.][0-9]+[.][0-9]+$' then
      raise exception 'forbidden: update ProcureMate Desktop to use a trial camera';
    end if;
    if string_to_array(v_version, '.')::integer[] < array[0,3,19] then
      raise exception 'forbidden: update ProcureMate Desktop to use a trial camera';
    end if;
  end if;
  select count(*) into v_used from public.cameras
    where organization_id = new.organization_id and id <> new.id
      and connection_type not in ('webcam','phone')
      and (room_id is not null or status = 'active');
  if v_used >= v_capacity then
    raise exception 'conflict: camera allowance reached. Disconnect an existing camera or review Settings > Billing';
  end if;
  return new;
end $$;
revoke all on function public.guard_camera_plan_capacity() from public, anon, authenticated;

drop trigger guard_camera_plan_capacity on public.cameras;
create trigger guard_camera_plan_capacity
  before insert or update of room_id, status, organization_id, connection_type
  on public.cameras for each row execute function public.guard_camera_plan_capacity();

create or replace function public.guard_billing_plan_entitlements() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_trial boolean; v_capacity integer; v_used integer;
begin
  new.ai_included_micros := case when new.plan = 'pro' then 30000000 else 10000000 end;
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

notify pgrst, 'reload schema';
commit;
