-- =============================================================================
-- Foundation Spec v2 §5.2 — confirm-before-persist org creation.
--
-- The onboarding agent infers a profile in chat-session state and persists
-- NOTHING until the user confirms. On confirmation this RPC does the whole
-- create in ONE transaction (org + owner membership + per-vertical settings +
-- onboarding_status), so a mid-conversation bounce leaves no orphan org — the
-- bug in the old eager, non-transactional bootstrapUserOrg path.
--
-- Idempotent: if the caller already has an active org (e.g. double-submit, or
-- an invited user), it returns that org instead of creating a second one.
-- =============================================================================

create or replace function create_org_from_onboarding(
  p_name              text,
  p_vertical          vertical_t,
  p_vertical_subtype  text default null,
  p_size_metric       text default null,
  p_city              text default null,
  p_state             text default null,
  p_optimization_mode text default 'smart'
) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_uid      uuid := auth.uid();
  v_email    text := lower(coalesce(auth.jwt() ->> 'email', ''));
  v_org_id   uuid;
  v_existing uuid;
  v_mode     text := coalesce(nullif(trim(p_optimization_mode), ''), 'smart');
begin
  if v_uid is null then
    raise exception 'forbidden: not authenticated';
  end if;
  if p_name is null or trim(p_name) = '' then
    raise exception 'invalid: organization name required';
  end if;

  -- No orphans / no doubles: if this user already has an active org, return it.
  select organization_id into v_existing
    from users where id = v_uid and removed_at is null;
  if v_existing is not null then
    return v_existing;
  end if;

  insert into organizations (
    name, vertical, vertical_subtype, size_metric, city, state,
    onboarding_status, vendor_universe_status
  ) values (
    trim(p_name), p_vertical, p_vertical_subtype, p_size_metric, p_city, p_state,
    -- vendor_universe_status stays 'pending' (queued): the vendor-universe
    -- research engine is a separate, not-yet-built component, so we do not
    -- claim 'researching' and leave the dashboard spinning forever.
    'org_created', 'pending'
  ) returning id into v_org_id;

  insert into users (id, organization_id, email, role)
  values (v_uid, v_org_id, v_email, 'owner')
  on conflict (id) do update
    set organization_id = excluded.organization_id, role = 'owner';

  -- created_by + slug after the user row exists (created_by FKs users).
  update organizations
     set created_by = v_uid,
         slug = regexp_replace(lower(trim(p_name)), '[^a-z0-9]+', '-', 'g')
                || '-' || substr(v_org_id::text, 1, 8)
   where id = v_org_id;

  -- Seed org_settings, including the per-vertical default optimization mode
  -- (§5.3.1) the caller resolved from VERTICAL_CONFIGS.
  insert into org_settings (organization_id, key, value) values
    (v_org_id, 'vision.confidence_high_threshold', '0.85'::jsonb),
    (v_org_id, 'vision.confidence_medium_threshold', '0.6'::jsonb),
    (v_org_id, 'recommendation.stale_window', '"14 days"'::jsonb),
    (v_org_id, 'recommendation.dismiss_resurface', '"30 days"'::jsonb),
    (v_org_id, 'optimization.default_mode', to_jsonb(v_mode))
  on conflict (organization_id, key) do nothing;

  return v_org_id;
end $$;

revoke all on function create_org_from_onboarding(text, vertical_t, text, text, text, text, text)
  from public, anon;
grant execute on function create_org_from_onboarding(text, vertical_t, text, text, text, text, text)
  to authenticated;

-- Advance the onboarding state machine (§5.8). Owner-scoped to the caller's org.
create or replace function advance_onboarding_status(p_status onboarding_status_t)
returns void
language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := current_organization_id();
begin
  if v_org is null then
    raise exception 'forbidden: no active organization';
  end if;
  update organizations set onboarding_status = p_status where id = v_org;
  if p_status = 'complete' then
    update organizations set onboarded_at = coalesce(onboarded_at, now()) where id = v_org;
  end if;
end $$;

revoke all on function advance_onboarding_status(onboarding_status_t) from public, anon;
grant execute on function advance_onboarding_status(onboarding_status_t) to authenticated;
