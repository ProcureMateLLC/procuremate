-- Retire vision.confidence_medium_threshold: nothing has ever read it.
--
-- The key was seeded with the first settings table (0029) for a "medium
-- confidence" band no gate ever implemented; every camera and vision writer
-- reads vision.confidence_high_threshold (and, for camera writes,
-- vision.auto_apply_enabled) only. The web settings API stopped accepting the
-- key in the same change.
--
--   1. set_org_setting no longer accepts it (20260811174059's body, minus the key).
--   2. create_org_with_locations no longer seeds it for a new organization
--      (0077's body, minus that one row; name and type now schema-qualified).
--   3. Every stored row is deleted, last, so no new row can follow the delete.
--
-- create_org_from_onboarding (0049) still names the key in its seed, but no
-- app code calls that superseded function; it is left for the cleanup that
-- drops it rather than replayed here.
--
-- Forward-only. To undo, restore the two prior definitions in a new migration;
-- the deleted values were the seed default (0.6) everywhere a row existed and
-- were never read, so nothing depends on them coming back.

create or replace function public.set_org_setting(p_key text, p_value jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid := current_organization_id();
begin
  if role_has_capability(auth.uid(), 'settings.write') is not true then
    raise exception 'forbidden: capability';
  end if;
  if p_key NOT IN (
    'vision.confidence_high_threshold',
    'vision.auto_apply_enabled',
    'recommendation.stale_window',
    'recommendation.dismiss_resurface',
    'optimization.default_mode',
    'savings.min_savings_pct',
    'compliance.data_notice_visible',
    'compliance.data_notice_text'
  ) then
    raise exception 'invalid: unknown setting key %', p_key;
  end if;
  -- The switch is the one key here that authorizes machine writes, so it is
  -- the one key whose type is checked. A string "false" is truthy in more
  -- languages than it is not; storing it would read as ON to a future consumer.
  if p_key = 'vision.auto_apply_enabled'
     and jsonb_typeof(p_value) is distinct from 'boolean' then
    raise exception 'invalid: vision.auto_apply_enabled must be true or false';
  end if;
  insert into org_settings (organization_id, key, value, updated_at, updated_by)
    values (v_org, p_key, p_value, now(), auth.uid())
    on conflict (organization_id, key)
      do update set value = excluded.value,
                    updated_at = now(),
                    updated_by = excluded.updated_by;
end $$;
grant execute on function public.set_org_setting(text, jsonb) to authenticated;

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

revoke all on function public.create_org_with_locations(text, public.vertical_t, text[], text, text)
  from public, anon;
grant execute on function public.create_org_with_locations(text, public.vertical_t, text[], text, text)
  to authenticated;

delete from public.org_settings where key = 'vision.confidence_medium_threshold';
