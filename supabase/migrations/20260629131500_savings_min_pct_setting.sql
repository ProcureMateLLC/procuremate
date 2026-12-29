-- =============================================================================
-- savings.min_savings_pct — the "recommend cheaper suppliers when savings exceed
-- X%" Settings control. Stored as an integer percent (0 = off / show all).
--
-- Adds the key to the set_org_setting whitelist (the gated writer from 0034) and
-- seeds 0 for existing orgs so the Buy board's current surfacing is unchanged
-- until an admin opts in. Reads coalesce to 0 in code, so no org-creation seed
-- change is required.
-- =============================================================================

create or replace function set_org_setting(p_key text, p_value jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid := current_organization_id();
begin
  if role_has_capability(auth.uid(), 'settings.write') is not true then
    raise exception 'forbidden: capability';
  end if;
  if p_key NOT IN (
    'vision.confidence_high_threshold',
    'vision.confidence_medium_threshold',
    'recommendation.stale_window',
    'recommendation.dismiss_resurface',
    'optimization.default_mode',
    'savings.min_savings_pct'
  ) then
    raise exception 'invalid: unknown setting key %', p_key;
  end if;
  insert into org_settings (organization_id, key, value, updated_at, updated_by)
    values (v_org, p_key, p_value, now(), auth.uid())
    on conflict (organization_id, key)
      do update set value = excluded.value,
                    updated_at = now(),
                    updated_by = excluded.updated_by;
end $$;

insert into org_settings (organization_id, key, value)
select id, 'savings.min_savings_pct', '0'::jsonb from organizations
on conflict (organization_id, key) do nothing;
