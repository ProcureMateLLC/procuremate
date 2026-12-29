-- Autonomous mode closeout (PM-497), two fixes from the 2026-10-22 audit of #1109.
-- the team approved PM-497 on 2026-10-22 (16:31 EDT, full approval for the day's work);
-- the coordinating session's closeout audit asked for both.
--
-- 1. set_camera_autonomous_mode (body from 20261022200000) kept nothing of an exact
--    accepted policy: turning the mode on upserted vision.semantic_accepted_policy =
--    {mode:'autonomous', ...} over a stored model/policy/receipt acceptance, so the
--    per-policy acceptance was lost for good. Now the autonomous record carries the
--    exact policy it replaced, untouched, under exact_policy, and turning the mode
--    off puts that value back as it was. Off still sets vision.auto_apply_enabled to
--    false, so off stops every automatic write; the restored policy writes again only
--    when the service role turns vision.auto_apply_enabled back on, the way an exact
--    policy is activated in the first place. The gate is unchanged: autonomous mode
--    accepts every reading an exact policy would. Turning the mode on again keeps the
--    exact policy it already holds and never nests one autonomous record in another.
--    The closeout audit found no exact policy stored for any organization in
--    production, so nothing is carried or restored today.
-- 2. set_org_setting (body from 20261001152100) still accepted
--    vision.auto_apply_enabled, so any settings.write holder could flip the switch
--    through PostgREST without set_camera_autonomous_mode's owner/manager check and
--    audit row. /api/org-settings already refuses the key (422); the RPC now refuses
--    it too ('invalid: unknown setting key'), and its type check for that key goes.
--    Only set_camera_autonomous_mode writes the switch.
--
-- Live safety: two function bodies; no table is touched and no setting changes. The
-- running web never calls set_org_setting with that key, and set_camera_autonomous_mode
-- keeps its signature and its answer. Reversal: restore set_org_setting from
-- 20261001152100 and set_camera_autonomous_mode from 20261022200000 in a forward
-- migration.
begin;
set local lock_timeout = '10s';

create or replace function public.set_org_setting(p_key text, p_value jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid := current_organization_id();
begin
  if role_has_capability(auth.uid(), 'settings.write') is not true then
    raise exception 'forbidden: capability';
  end if;
  -- vision.auto_apply_enabled is written only by set_camera_autonomous_mode.
  if p_key NOT IN (
    'vision.confidence_high_threshold',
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

-- The one switch for autonomous mode. The gate reads both settings FOR SHARE, so
-- locking them here orders a change against a gate already deciding.
create or replace function public.set_camera_autonomous_mode(p_enabled boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_org uuid := public.current_organization_id();
  v_user uuid := auth.uid();
  v_now timestamptz := now();
  v_current jsonb;
  v_kept jsonb;
begin
  if v_org is null or v_user is null
    or public.role_has_capability(v_user,'settings.write') is not true
    or public.is_owner_or_manager() is not true then
    raise exception 'forbidden: capability';
  end if;
  if p_enabled is null then raise exception 'invalid: autonomous mode must be on or off'; end if;
  perform 1 from public.org_settings where organization_id=v_org
    and key in ('vision.auto_apply_enabled','vision.semantic_accepted_policy') order by key for update;
  select value into v_current from public.org_settings
    where organization_id=v_org and key='vision.semantic_accepted_policy';
  -- An exact accepted policy (model, policy and receipt), kept as it was stored.
  v_kept := case
    when v_current is null then null
    when pg_catalog.jsonb_typeof(v_current)='object' and v_current->>'mode'='autonomous'
      then v_current->'exact_policy'
    else v_current end;
  if p_enabled then
    insert into public.org_settings(organization_id,key,value,updated_at,updated_by)
      values (v_org,'vision.semantic_accepted_policy',
        pg_catalog.jsonb_build_object('mode','autonomous','accepted_by',v_user,'accepted_at',v_now)
          || case when v_kept is null then '{}'::jsonb
               else pg_catalog.jsonb_build_object('exact_policy',v_kept) end,
        v_now,v_user)
      on conflict (organization_id,key) do update
        set value=excluded.value,updated_at=excluded.updated_at,updated_by=excluded.updated_by;
  elsif pg_catalog.jsonb_typeof(v_current)='object' and v_current->>'mode'='autonomous' then
    if v_kept is null then
      delete from public.org_settings where organization_id=v_org
        and key='vision.semantic_accepted_policy';
    else
      update public.org_settings set value=v_kept,updated_at=v_now,updated_by=v_user
        where organization_id=v_org and key='vision.semantic_accepted_policy';
    end if;
  end if;
  insert into public.org_settings(organization_id,key,value,updated_at,updated_by)
    values (v_org,'vision.auto_apply_enabled',pg_catalog.to_jsonb(p_enabled),v_now,v_user)
    on conflict (organization_id,key) do update
      set value=excluded.value,updated_at=excluded.updated_at,updated_by=excluded.updated_by;
  perform public.audit_log_write(v_org,v_user,null,'org_settings_updated'::public.audit_action_t,
    'org_setting','vision.camera_autonomous_mode',pg_catalog.jsonb_build_object('enabled',p_enabled));
  return pg_catalog.jsonb_build_object('enabled',p_enabled,'changed_at',v_now);
end $$;
revoke all on function public.set_camera_autonomous_mode(boolean) from public,anon;
grant execute on function public.set_camera_autonomous_mode(boolean) to authenticated;

notify pgrst, 'reload schema';
commit;
