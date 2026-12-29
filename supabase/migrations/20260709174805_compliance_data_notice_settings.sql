-- 20260709174805_compliance_data_notice_settings.sql
-- PM-299: let the org-level data-processing notice config save through the
-- existing gated set_org_setting seam (capability + org guarded), rather than a
-- second service-role route. Two new whitelisted keys:
--   compliance.data_notice_visible : boolean — show the notice to end users
--   compliance.data_notice_text    : string  — optional custom text appended to
--                                              the product-supplied base notice
--
-- NB: the whitelist below carries forward the FULL current set. set_org_setting
-- has been redefined a few times (0034 seeded 5 keys; 20260629131500 added
-- savings.min_savings_pct) — this rebuilds it from the latest committed version
-- plus the 2 new compliance keys, so no prior key is dropped. This file is the
-- LAST set_org_setting definition in replay order, so a fresh `db reset` ends on
-- the 8-key whitelist that matches prod (verified by introspection).
--
-- RECONCILIATION: applied to prod 2026-07-09 via MCP (schema_migrations name
-- `compliance_data_notice_settings`, version 20260709174805); the .sql was never
-- committed (squash-merge dropped it). Recreated here EXACTLY as it exists in
-- prod. Idempotent (CREATE OR REPLACE) — a no-op against prod.

create or replace function public.set_org_setting(p_key text, p_value jsonb)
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
    'savings.min_savings_pct',
    'compliance.data_notice_visible',
    'compliance.data_notice_text'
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
grant execute on function public.set_org_setting(text, jsonb) to authenticated;
