-- =============================================================================
-- 0034_set_org_setting_and_unsnooze — two gated RPCs.
--   * set_org_setting: writes to org_settings with hardcoded whitelist on the
--     5 known keys seeded by 0029. Unknown keys raise rather than silently
--     write. New keys require BOTH a new seed AND a whitelist update — explicit
--     two-step that prevents silent drift.
--   * unsnooze_recommendation: individual rec wake-up (was missing from 0031;
--     only engine_resurface_snoozed existed as a batch service-role action).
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
    'optimization.default_mode'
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
grant execute on function set_org_setting(text, jsonb) to authenticated;

create or replace function unsnooze_recommendation(p_rec uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid := current_organization_id();
begin
  if role_has_capability(auth.uid(), 'recommendation.act') is not true then
    raise exception 'forbidden: capability';
  end if;
  update recommendations
     set status = 'active', snoozed_until = null, updated_at = now()
   where id = p_rec and organization_id = v_org and status = 'snoozed';
  if not found then
    raise exception 'forbidden: rec not snoozed or not in org';
  end if;
end $$;
grant execute on function unsnooze_recommendation(uuid) to authenticated;
