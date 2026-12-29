-- Automatic camera writes become an explicit, per-organization decision.
--
-- 20260801010000 defined what evidence a delta needs before it may change
-- authoritative inventory (machine corroboration, verified event evidence, a
-- strong catalog match, base-unit quantities, org confidence threshold). It did
-- not define WHO opted in. Until now the answer was "everyone, implicitly" —
-- the moment an agent produced qualifying evidence, stock moved with nobody
-- looking. That is the wrong default for a product deployed in a nursing/rehab
-- facility whose detection accuracy has never been measured against real
-- footage (docs/vision/eval-set is still empty).
--
-- This adds `vision.auto_apply_enabled` as the final condition on the automatic
-- branch. While it is off, every delta routes to `needs_review` exactly as it
-- does today, so this migration is behaviour-preserving on merge: it changes who
-- may later turn writing on, not what happens now.
--
-- Existing organizations get an explicit `false` row so the posture is visible
-- in `select * from org_settings` rather than implied. Organizations created
-- later get NO row and inherit the same answer from the default below — the
-- org-creation bootstrap is deliberately left alone, matching how
-- 20260629131500 added savings.min_savings_pct. That means the default has to
-- carry the safety on its own, which is why it fails closed three ways: a
-- missing row, a non-boolean value, and any error reading the setting all
-- resolve to false. An organization cannot end up auto-writing by accident.
--
-- The rest of the function is 20260801010000 verbatim.

-- 1. Seed every existing organization explicitly rather than relying on the
--    coalesce default, so `select * from org_settings` shows the real posture.
insert into public.org_settings (organization_id, key, value)
select o.id, 'vision.auto_apply_enabled', 'false'::jsonb
  from public.organizations o
on conflict (organization_id, key) do nothing;

-- 2. Let an admin flip it. set_org_setting is an allowlist, so a key missing
--    from it is unreachable from the app no matter what the UI sends.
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

-- 3. The gate itself.
create or replace function public.apply_inference_result(p_result uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_is_service boolean := auth.role() = 'service_role';
  v_org uuid;
  v_camera uuid;
  v_room uuid;
  v_status_existing text;
  -- Exact display-name matches score 1.0 and canonical/alias matches score
  -- 0.95. Lower-scoring fuzzy matches are useful review suggestions, but are
  -- never strong enough to change authoritative inventory automatically.
  c_auto_match constant numeric := 0.95;
  c_max_quantity constant bigint := 1000000;
  v_high numeric := 0.85;
  v_auto_apply boolean := false;
  v_status text := 'approved';
  v_deltas jsonb;
  v_d jsonb;
  v_existing jsonb;
  v_item uuid;
  v_qty integer;
  v_existing_qty integer;
  v_sum bigint;
  v_on_hand integer;
  v_conf numeric;
  v_machine_corroborated boolean;
  v_event_evidence_verified boolean;
  v_quantity_basis text;
  v_class text;
  v_match_score numeric;
  v_match_ambig boolean;
  v_pending jsonb := '[]'::jsonb;
  v_ready jsonb := '[]'::jsonb;
  v_change uuid;
  v_source_index integer;
  v_existing_index integer;
  v_conflicting_items uuid[] := array[]::uuid[];
begin
  if v_is_service then
    select ir.organization_id, ir.camera_id, ir.source_room_id, ir.deltas, ir.status
      into v_org, v_camera, v_room, v_deltas, v_status_existing
      from public.inference_results ir
     where ir.id = p_result
     for update;
    if not found then
      raise exception 'not found: inference result';
    end if;
  else
    v_org := public.current_organization_id();
    if public.role_has_capability(auth.uid(), 'vision.accept') is not true then
      raise exception 'forbidden: capability';
    end if;
    select ir.camera_id, ir.source_room_id, ir.deltas, ir.status
      into v_camera, v_room, v_deltas, v_status_existing
      from public.inference_results ir
     where ir.id = p_result
       and ir.organization_id = v_org
     for update;
    if not found then
      raise exception 'forbidden: result not in org';
    end if;
  end if;

  if v_status_existing is distinct from 'pending'
     or exists (
       select 1
         from public.inventory_changes ic
        where ic.inference_result_id = p_result
     ) then
    return;
  end if;

  perform 1
    from public.cameras c
   where c.id = v_camera
     and c.organization_id = v_org
   for update;
  if not found then
    update public.inference_results
       set status = 'needs_review',
           pending_deltas = coalesce(v_deltas, '[]'::jsonb),
           reviewed_by = case when v_is_service then reviewed_by else auth.uid() end,
           reviewed_at = case when v_is_service then reviewed_at else now() end
     where id = p_result;
    return;
  end if;

  select r.id
    into v_room
    from public.rooms r
   where r.organization_id = v_org
     and r.id = v_room
     and lower(r.name) not in ('unassigned', 'receiving')
   for update;
  if not found then
    update public.inference_results
       set status = 'needs_review',
           pending_deltas = coalesce(v_deltas, '[]'::jsonb),
           reviewed_by = case when v_is_service then reviewed_by else auth.uid() end,
           reviewed_at = case when v_is_service then reviewed_at else now() end
     where id = p_result;
    return;
  end if;

  begin
    v_high := coalesce(
      (public.org_setting(v_org, 'vision.confidence_high_threshold') #>> '{}')::numeric,
      0.85
    );
  exception when others then
    v_high := 0.85;
  end;
  if v_high < 0 or v_high > 1 then
    v_high := 0.85;
  end if;

  -- The organization's automatic-write switch. Absent, malformed, or any value
  -- other than true means OFF: an org that has never heard of this setting can
  -- never be auto-writing because of it.
  begin
    v_auto_apply := coalesce(
      (public.org_setting(v_org, 'vision.auto_apply_enabled') #>> '{}')::boolean,
      false
    );
  exception when others then
    v_auto_apply := false;
  end;

  if jsonb_typeof(coalesce(v_deltas, '[]'::jsonb)) <> 'array' then
    update public.inference_results
       set status = 'needs_review',
           pending_deltas = '[]'::jsonb
     where id = p_result;
    return;
  end if;

  for v_d, v_source_index in
    select value, (ordinality - 1)::integer
      from jsonb_array_elements(coalesce(v_deltas, '[]'::jsonb))
      with ordinality
  loop
    v_d := v_d || jsonb_build_object('source_index', v_source_index);
    v_match_score := null;
    v_match_ambig := false;
    begin
      v_qty := nullif(v_d->>'quantity', '')::integer;
      v_conf := nullif(v_d->>'confidence', '')::numeric;
      v_machine_corroborated := coalesce(
        (v_d->>'machine_corroborated')::boolean,
        false
      );
      v_event_evidence_verified := coalesce(
        (v_d->>'event_evidence_verified')::boolean,
        false
      );
      v_quantity_basis := nullif(v_d->>'quantity_basis', '');
      v_class := nullif(btrim(v_d->>'class_name'), '');
    exception when others then
      raise warning 'apply_inference_result %: delta parse failed: %', p_result, sqlerrm;
      v_status := 'needs_review';
      v_pending := v_pending || (v_d - 'inventory_item_id');
      continue;
    end;

    -- The service payload may propose an inventory_item_id, but automatic
    -- authority always comes from a fresh source-room match.
    v_d := v_d - 'inventory_item_id' - 'suggested_inventory_item_id';
    v_item := null;
    if v_class is not null then
      select matched.item_id, matched.score, matched.ambiguous
        into v_item, v_match_score, v_match_ambig
        from public.match_inventory_item(v_org, v_room, v_class) matched;
    end if;
    if v_item is not null then
      v_d := v_d || jsonb_build_object(
        'matched', true,
        'match_score', v_match_score,
        'match_ambiguous', v_match_ambig,
        'suggested_inventory_item_id', v_item::text
      );
    end if;

    if v_item is null
       or v_qty is null
       or v_qty = 0
       or abs(v_qty::bigint) > c_max_quantity
       or v_conf is null
       or v_conf < 0
       or v_conf > 1
       or v_match_ambig
       or coalesce(v_match_score, 0) < c_auto_match then
      v_status := 'needs_review';
      v_pending := v_pending || v_d;
      continue;
    end if;

    -- A strong suggestion is stable during review; weak suggestions above keep
    -- only suggested_inventory_item_id and therefore remain editable.
    v_d := jsonb_set(v_d, '{inventory_item_id}', to_jsonb(v_item::text));

    if not v_auto_apply
       or not v_machine_corroborated
       or not v_event_evidence_verified
       or v_conf < v_high
       or v_quantity_basis is distinct from 'base_units' then
      v_status := 'needs_review';
      v_pending := v_pending || v_d;
      continue;
    end if;

    if v_item = any(v_conflicting_items) then
      v_status := 'needs_review';
      v_pending := v_pending || v_d;
      continue;
    end if;

    v_existing := null;
    v_existing_index := null;
    select entry.value, (entry.ordinality - 1)::integer
      into v_existing, v_existing_index
      from jsonb_array_elements(v_ready) with ordinality as entry(value, ordinality)
     where (entry.value->>'inventory_item_id')::uuid = v_item
     limit 1;

    if v_existing is null then
      v_ready := v_ready || v_d;
      continue;
    end if;

    v_existing_qty := (v_existing->>'quantity')::integer;
    if sign(v_existing_qty) is distinct from sign(v_qty) then
      v_ready := v_ready - v_existing_index;
      v_pending := v_pending || v_existing || v_d;
      v_conflicting_items := array_append(v_conflicting_items, v_item);
      v_status := 'needs_review';
      continue;
    end if;

    v_sum := v_existing_qty::bigint + v_qty::bigint;
    if v_sum = 0 or abs(v_sum) > c_max_quantity then
      v_ready := v_ready - v_existing_index;
      v_pending := v_pending || v_existing || v_d;
      v_conflicting_items := array_append(v_conflicting_items, v_item);
      v_status := 'needs_review';
      continue;
    end if;
    v_ready := jsonb_set(
      v_ready,
      array[v_existing_index::text, 'quantity'],
      to_jsonb(v_sum::integer)
    );
    v_ready := jsonb_set(
      v_ready,
      array[v_existing_index::text, 'source_indices'],
      coalesce(v_existing->'source_indices', jsonb_build_array(v_existing->'source_index'))
        || to_jsonb(v_source_index)
    );
  end loop;

  perform 1
    from public.inventory_items ii
   where ii.id in (
     select distinct (value->>'inventory_item_id')::uuid
       from jsonb_array_elements(v_ready)
   )
     and ii.organization_id = v_org
     and ii.room_id = v_room
     and ii.removed_at is null
   order by ii.id
   for update;

  for v_d in
    select value
      from jsonb_array_elements(v_ready)
     order by (value->>'inventory_item_id')::uuid
  loop
    v_item := (v_d->>'inventory_item_id')::uuid;
    v_qty := (v_d->>'quantity')::integer;

    select ii.quantity_on_hand
      into v_on_hand
      from public.inventory_items ii
     where ii.id = v_item
       and ii.organization_id = v_org
       and ii.room_id = v_room
       and ii.removed_at is null;
    if not found then
      v_status := 'needs_review';
      v_pending := v_pending || v_d;
      continue;
    end if;
    if v_qty < 0 and v_on_hand::bigint + v_qty::bigint < 0 then
      v_status := 'needs_review';
      v_pending := v_pending || v_d;
      continue;
    end if;

    begin
      v_change := public.apply_inventory_change(
        v_org,
        v_item,
        v_qty,
        'camera',
        null::uuid,
        jsonb_build_object(
          'kind', 'vision_verified',
          'camera_id', v_camera,
          'room_id', v_room,
          'inference_result_id', p_result,
          'machine_corroborated', true,
          'event_evidence_verified', true,
          'confidence', v_d->'confidence',
          'quantity_basis', 'base_units'
        )::text,
        case when v_is_service then null else auth.uid() end
      );
      update public.inventory_changes
         set inference_result_id = p_result
       where id = v_change;
    exception when others then
      raise warning 'apply_inference_result %: verified apply failed: %',
        p_result, sqlerrm;
      v_status := 'needs_review';
      v_pending := v_pending || v_d;
    end;
  end loop;

  update public.inference_results
     set status = v_status,
         pending_deltas = case
           when v_status = 'needs_review' then v_pending
           else null
         end,
         reviewed_by = case when v_is_service then reviewed_by else auth.uid() end,
         reviewed_at = case when v_is_service then reviewed_at else now() end
   where id = p_result;
end;
$$;

revoke execute on function public.apply_inference_result(uuid)
  from public, anon, authenticated;
grant execute on function public.apply_inference_result(uuid)
  to service_role;


notify pgrst, 'reload schema';
