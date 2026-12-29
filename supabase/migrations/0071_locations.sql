-- =============================================================================
-- Location Architecture + Onboarding Redesign (Location Spec v1 §2, §3).
--
-- Introduces `location` as a first-class object: a named physical space within a
-- facility (= organization) where supplies are stored. A facility has one or more
-- locations; a location optionally has one camera. Onboarding now produces at
-- least one location before the user reaches the dashboard (§3.1, hard requirement).
--
-- Scope of this migration: the Location object (§2.2) + the atomic
-- create-facility-with-locations path used by the redesigned onboarding (§3.4).
-- The item.location_id retrofit (§2.3) and the locations management page (§5.4)
-- are owned separately and out of scope here.
-- =============================================================================

create table if not exists locations (
  id uuid primary key default uuid_generate_v4(),
  organization_id uuid not null references organizations(id) on delete cascade,
  name text not null,
  -- One camera per location maximum; a location can exist without a camera (§2.1).
  camera_id uuid references cameras(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists locations_org_idx on locations(organization_id);
create index if not exists locations_camera_idx on locations(camera_id);

create trigger trg_locations_updated_at before update on locations
  for each row execute function set_updated_at();

-- Strict tenant isolation, mirroring the generic per-org policy block in
-- 0002_rls_policies.sql. Service role bypasses RLS for trusted server logic.
alter table locations enable row level security;

create policy "locations_select" on locations for select to authenticated
  using (organization_id = current_organization_id());
create policy "locations_insert" on locations for insert to authenticated
  with check (organization_id = current_organization_id());
create policy "locations_update" on locations for update to authenticated
  using (organization_id = current_organization_id())
  with check (organization_id = current_organization_id());
create policy "locations_delete" on locations for delete to authenticated
  using (organization_id = current_organization_id());

-- =============================================================================
-- create_org_with_locations — confirm-before-persist org creation for the
-- redesigned 3-step onboarding (§3.4).
--
-- On confirmation we create the Facility (organization), the owner membership,
-- per-vertical settings AND every selected Location in ONE transaction, then mark
-- onboarding complete — so the user never lands on the dashboard without at least
-- one location existing (§3.1).
--
-- Idempotent: if the caller already has an active org (double-submit, invited
-- user, or a legacy mid-flow org), it reuses that org, backfills any locations it
-- is still missing, and marks onboarding complete. No orphan / duplicate orgs.
--
-- Supersedes create_org_from_onboarding for the onboarding surface; that function
-- is retained for any callers that have not yet migrated.
-- =============================================================================
create or replace function create_org_with_locations(
  p_name              text,
  p_vertical          vertical_t,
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

  -- Normalize the location names: trim, drop blanks, de-duplicate (case-
  -- insensitive), preserve first-seen order. At least one is required (§3.3).
  select coalesce(
           array_agg(n order by ord),
           array[]::text[]
         )
    into v_names
    from (
      select distinct on (lower(trim(n))) trim(n) as n, ord
        from unnest(p_location_names) with ordinality as t(n, ord)
       where n is not null and trim(n) <> ''
       order by lower(trim(n)), ord
    ) deduped;

  if v_names is null or array_length(v_names, 1) is null then
    raise exception 'invalid: at least one location is required';
  end if;

  -- Reuse an existing org if the user already has one (no orphans / no doubles).
  select organization_id into v_existing
    from users where id = v_uid and removed_at is null;

  if v_existing is not null then
    v_org_id := v_existing;
  else
    insert into organizations (
      name, vertical, vertical_subtype,
      onboarding_status, vendor_universe_status
    ) values (
      trim(p_name), p_vertical, p_vertical_subtype,
      -- vendor_universe_status stays 'pending' (queued): the vendor-universe
      -- research engine is a separate component the caller kicks off after this.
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

    insert into org_settings (organization_id, key, value) values
      (v_org_id, 'vision.confidence_high_threshold', '0.85'::jsonb),
      (v_org_id, 'vision.confidence_medium_threshold', '0.6'::jsonb),
      (v_org_id, 'recommendation.stale_window', '"14 days"'::jsonb),
      (v_org_id, 'recommendation.dismiss_resurface', '"30 days"'::jsonb),
      (v_org_id, 'optimization.default_mode', to_jsonb(v_mode))
    on conflict (organization_id, key) do nothing;
  end if;

  -- Create the selected locations, skipping any that already exist for this org
  -- (case-insensitive) so re-confirmation never duplicates a room.
  foreach v_name in array v_names loop
    if not exists (
      select 1 from locations
       where organization_id = v_org_id
         and lower(name) = lower(v_name)
    ) then
      insert into locations (organization_id, name) values (v_org_id, v_name);
    end if;
  end loop;

  -- Onboarding is finished once a facility and its locations exist (§3.4):
  -- the redesigned flow has no steps after this point.
  update organizations
     set onboarding_status = 'complete',
         onboarded_at = coalesce(onboarded_at, now())
   where id = v_org_id;

  return v_org_id;
end $$;

revoke all on function create_org_with_locations(text, vertical_t, text[], text, text)
  from public, anon;
grant execute on function create_org_with_locations(text, vertical_t, text[], text, text)
  to authenticated;
