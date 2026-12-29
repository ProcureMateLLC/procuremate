-- PM-521 / PM-637: one camera during an unexpired 30-day trial.
-- During the trial, Pro with a card on file (a real checkout, which Stripe keeps
-- 'trialing' until the trial ends) gets its full 1 + paid allowance; anyone else
-- gets one camera, so choosing Pro without a card is not a larger free trial.
-- Outside the trial the plan rule is unchanged: Pro keeps 1 + paid cameras
-- whatever its billing status (billing enforcement is a separate switch).
-- No pricing, date reset or backfill.
begin;
set local lock_timeout = '10s';

-- Preserve the tenant row lock that serializes concurrent camera assignments.
create or replace function public.guard_camera_plan_capacity() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_org public.organizations%rowtype; v_trial boolean; v_paid boolean; v_capacity integer;
  v_used integer; v_version text;
begin
  if tg_op = 'UPDATE' and new.organization_id is distinct from old.organization_id then
    raise exception 'forbidden: camera organization cannot change';
  end if;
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
      and (room_id is not null or status = 'active');
  if v_used >= v_capacity then
    raise exception 'conflict: camera allowance reached. Disconnect an existing camera or review Settings > Billing';
  end if;
  return new;
end $$;
revoke all on function public.guard_camera_plan_capacity() from public, anon, authenticated;

-- Plan changes keep their existing capacity guard. During an unexpired trial
-- the one trial camera must not prevent choosing Starter.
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
    and (room_id is not null or status = 'active');
  if v_used > v_capacity and coalesce(current_setting('procuremate.billing_force_sync', true), '') <> '1' then
    raise exception 'conflict: disconnect cameras above the new allowance before changing your plan';
  end if;
  return new;
end $$;
revoke all on function public.guard_billing_plan_entitlements() from public, anon, authenticated;
-- Repeated/concurrent first-run requests must reuse the same organization.
create or replace function public.create_org_with_locations(
  p_name              text,
  p_vertical          public.vertical_t,
  p_location_names    text[],
  p_vertical_subtype  text default null,
  p_optimization_mode text default 'smart'
) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_uid      uuid := auth.uid();
  v_email    text := lower(coalesce(auth.jwt() ->> 'email', ''));
  v_org_id   uuid;
  v_existing uuid;
  v_building uuid;
  v_mode     text := coalesce(nullif(trim(p_optimization_mode), ''), 'smart');
  v_names    text[];
  v_name     text;
begin
  if v_uid is null then
    raise exception 'forbidden: not authenticated';
  end if;
  if p_name is null or trim(p_name) = '' then
    raise exception 'invalid: organization name required';
  end if;

  select coalesce(array_agg(n order by ord), array[]::text[])
    into v_names
    from (
      select distinct on (lower(trim(n))) trim(n) as n, ord
        from unnest(p_location_names) with ordinality as t(n, ord)
       where n is not null and trim(n) <> ''
       order by lower(trim(n)), ord
    ) deduped;

  if v_names is null or array_length(v_names, 1) is null then
    raise exception 'invalid: at least one room is required';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 0));

  select organization_id into v_existing
    from users where id = v_uid and removed_at is null;

  if v_existing is not null then
    v_org_id := v_existing;
  else
    insert into organizations (
      name, vertical, vertical_subtype, onboarding_status, vendor_universe_status
    ) values (
      trim(p_name), p_vertical, p_vertical_subtype, 'org_created', 'pending'
    ) returning id into v_org_id;

    insert into users (id, organization_id, email, role)
    values (v_uid, v_org_id, v_email, 'owner')
    on conflict (id) do update
      set organization_id = excluded.organization_id, role = 'owner';

    update organizations
       set created_by = v_uid,
           slug = regexp_replace(lower(trim(p_name)), '[^a-z0-9]+', '-', 'g')
                  || '-' || substr(v_org_id::text, 1, 8)
     where id = v_org_id;

    insert into org_settings (organization_id, key, value) values
      (v_org_id, 'vision.confidence_high_threshold', '0.85'::jsonb),
      (v_org_id, 'recommendation.stale_window', '"14 days"'::jsonb),
      (v_org_id, 'recommendation.dismiss_resurface', '"30 days"'::jsonb),
      (v_org_id, 'optimization.default_mode', to_jsonb(v_mode))
    on conflict (organization_id, key) do nothing;
  end if;

  -- One building holds the onboarding rooms. Reuse the org's first building if it
  -- already has one (re-confirmation / invited user), else create "Main building".
  select id into v_building
    from locations where organization_id = v_org_id
    order by sort_order, created_at limit 1;
  if v_building is null then
    insert into locations (organization_id, name)
      values (v_org_id, 'Main building') returning id into v_building;
  end if;

  foreach v_name in array v_names loop
    if not exists (
      select 1 from rooms
       where location_id = v_building and lower(name) = lower(v_name)
    ) then
      insert into rooms (organization_id, location_id, name)
        values (v_org_id, v_building, v_name);
    end if;
  end loop;

  update organizations
     set onboarding_status = 'complete',
         onboarded_at = coalesce(onboarded_at, now())
   where id = v_org_id;

  return v_org_id;
end $$;

-- Phone setup uses the same trial decision; keep actor/tenant/expiry checks.
create or replace function camera_setup.assert_actor(p_org uuid,p_user uuid) returns void
language plpgsql set search_path = '' as $$
begin
  perform 1 from public.users u join public.organizations o on o.id=u.organization_id
    where u.id=p_user and u.organization_id=p_org and u.role in ('owner','manager')
      and u.removed_at is null and o.deleted_at is null for share of u;
  if not found then raise exception 'forbidden: camera setup requires a current administrator'; end if;
  if not exists(select 1 from public.organizations where id=p_org and (plan='pro' or (billing_status='trialing' and trial_ends_at > now()))) then
    raise exception 'forbidden: camera access requires an unexpired trial or paid Pro subscription';
  end if;
end $$;

create or replace function public.agent_phone_camera_setup_session(p_agent_id uuid,p_organization_id uuid,p_session_id uuid default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_session camera_setup.sessions;
begin
  if not exists(select 1 from public.agents where id=p_agent_id and organization_id=p_organization_id
    and token_hash is not null and status in ('online','offline')) then return 'null'::jsonb; end if;
  select s.* into v_session from camera_setup.sessions s
    join public.users u on u.id=s.requested_by and u.organization_id=s.organization_id
    join public.organizations o on o.id=s.organization_id
    where s.agent_id=p_agent_id and s.organization_id=p_organization_id
      and u.removed_at is null and u.role in ('owner','manager') and o.deleted_at is null and (o.plan='pro' or (o.billing_status='trialing' and o.trial_ends_at > now()))
      and ((p_session_id is null and s.state in ('armed','ready','authorized','prepared') and s.expires_at > clock_timestamp())
        or (p_session_id=s.id and s.state <> 'revoked' and (s.state='committed' or s.expires_at > clock_timestamp())))
    order by s.created_at desc limit 1;
  if not found then return 'null'::jsonb; end if;
  return camera_setup.receipt(v_session);
end $$;


commit;
