-- PM-533: restore the settings writer without reopening direct organization
-- UPDATE or the billing columns closed by 20260805180238.
-- Reversible: drop public.update_organization_settings(jsonb) in a forward
-- anti-migration. No table rewrite, backfill, or existing data change.
begin;

create function public.update_organization_settings(p_patch jsonb)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_org uuid := public.current_organization_id();
  v_key text;
  v_value jsonb;
  v_capacity numeric;
  v_hub uuid;
  v_saved jsonb;
begin
  if auth.uid() is null or v_org is null then
    raise exception 'forbidden: active workspace membership required';
  end if;
  if not public.is_owner_or_manager() then
    raise exception 'forbidden: only an admin can change organization settings';
  end if;
  if p_patch is null or jsonb_typeof(p_patch) <> 'object' or p_patch = '{}'::jsonb then
    raise exception 'invalid: provide at least one organization setting';
  end if;

  -- Validate the direct RPC boundary too: JSON strings must never be coerced
  -- into booleans/numbers, and omitted fields differ from an explicit null.
  for v_key, v_value in select key, value from jsonb_each(p_patch) loop
    case
      when v_key in ('name', 'vertical', 'city', 'state', 'address', 'tax_id', 'ai_model_tier') then
        if jsonb_typeof(v_value) <> 'string' then
          raise exception 'invalid: % must be text', v_key;
        end if;
      when v_key in ('monitoring_paused', 'notify_low_stock', 'notify_camera_offline',
                    'notify_review_queue', 'notify_daily_summary') then
        if jsonb_typeof(v_value) <> 'boolean' then
          raise exception 'invalid: % must be true or false', v_key;
        end if;
      when v_key = 'capacity' then
        if jsonb_typeof(v_value) not in ('number', 'null') then
          raise exception 'invalid: capacity must be a nonnegative integer or null';
        end if;
        v_capacity := (p_patch->>'capacity')::numeric;
        if v_capacity < 0 or v_capacity > 2147483647 or v_capacity <> trunc(v_capacity) then
          raise exception 'invalid: capacity must be a nonnegative integer or null';
        end if;
      when v_key = 'hub_location_id' then
        if jsonb_typeof(v_value) not in ('string', 'null') then
          raise exception 'invalid: hub_location_id must be a building id or null';
        end if;
        begin
          v_hub := (p_patch->>'hub_location_id')::uuid;
        exception when invalid_text_representation then
          raise exception 'invalid: hub_location_id must be a building id or null';
        end;
      else
        raise exception 'invalid: unsupported organization setting';
    end case;
  end loop;

  if p_patch ? 'name' and length(p_patch->>'name') = 0 then
    raise exception 'invalid: name must not be empty';
  end if;
  if p_patch ? 'vertical' and not (
    (p_patch->>'vertical') = any(enum_range(null::public.vertical_t)::text[])
  ) then
    raise exception 'invalid: unsupported vertical';
  end if;
  if p_patch ? 'ai_model_tier' and p_patch->>'ai_model_tier' not in ('fast', 'balanced', 'capable') then
    raise exception 'invalid: unsupported AI model tier';
  end if;

  -- The FK only proves existence. Keep the building in this tenant until the
  -- assignment commits, including when a delete or reassignment races it.
  if v_hub is not null then
    perform 1 from public.locations
      where id = v_hub and organization_id = v_org for share;
    if not found then
      raise exception 'invalid: That building is not in your organization';
    end if;
  end if;

  update public.organizations as o set
    name = case when p_patch ? 'name' then p_patch->>'name' else o.name end,
    vertical = case when p_patch ? 'vertical' then (p_patch->>'vertical')::public.vertical_t else o.vertical end,
    city = case when p_patch ? 'city' then p_patch->>'city' else o.city end,
    state = case when p_patch ? 'state' then p_patch->>'state' else o.state end,
    address = case when p_patch ? 'address' then p_patch->>'address' else o.address end,
    tax_id = case when p_patch ? 'tax_id' then p_patch->>'tax_id' else o.tax_id end,
    capacity = case when p_patch ? 'capacity' then v_capacity::integer else o.capacity end,
    hub_location_id = case when p_patch ? 'hub_location_id' then v_hub else o.hub_location_id end,
    monitoring_paused = case when p_patch ? 'monitoring_paused' then (p_patch->>'monitoring_paused')::boolean else o.monitoring_paused end,
    notify_low_stock = case when p_patch ? 'notify_low_stock' then (p_patch->>'notify_low_stock')::boolean else o.notify_low_stock end,
    notify_camera_offline = case when p_patch ? 'notify_camera_offline' then (p_patch->>'notify_camera_offline')::boolean else o.notify_camera_offline end,
    notify_review_queue = case when p_patch ? 'notify_review_queue' then (p_patch->>'notify_review_queue')::boolean else o.notify_review_queue end,
    notify_daily_summary = case when p_patch ? 'notify_daily_summary' then (p_patch->>'notify_daily_summary')::boolean else o.notify_daily_summary end,
    ai_model_tier = case when p_patch ? 'ai_model_tier' then p_patch->>'ai_model_tier' else o.ai_model_tier end
  where o.id = v_org and o.deleted_at is null
  returning to_jsonb(o) into v_saved;

  if not found then raise exception 'not found: organization'; end if;
  return v_saved;
end;
$$;

revoke all on function public.update_organization_settings(jsonb) from public, anon, service_role;
grant execute on function public.update_organization_settings(jsonb) to authenticated;
notify pgrst, 'reload schema';
commit;
