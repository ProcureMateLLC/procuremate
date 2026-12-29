-- Camera inference data-safety contract.
--
-- Machine corroboration is not human confirmation. Automatic writes require
-- all of the following evidence on each delta:
--   * machine_corroborated=true (before/after agreement from the on-site agent)
--   * event_evidence_verified=true (the directional event passed evidence checks)
--   * confidence at or above the organization's configured high threshold
--   * an unambiguous, strong source-room catalog match
--   * quantity_basis='base_units' (package counts never auto-write as units)
--
-- Weak catalog matches remain editable suggestions. Same-sign duplicate deltas
-- aggregate to one ledger change, conflicting directions route to review, and
-- camera removals can never make authoritative inventory negative.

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

    if not v_machine_corroborated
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

create or replace function public.approve_inference_result(p_result uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_org uuid := public.current_organization_id();
  v_camera uuid;
  v_room uuid;
  v_status_existing text;
  v_pending jsonb;
  v_d jsonb;
  v_item uuid;
  v_qty integer;
  v_change uuid;
begin
  if public.role_has_capability(auth.uid(), 'vision.accept') is not true then
    raise exception 'forbidden: capability';
  end if;
  select ir.camera_id, ir.source_room_id, ir.status, ir.pending_deltas
    into v_camera, v_room, v_status_existing, v_pending
    from public.inference_results ir
   where ir.id = p_result
     and ir.organization_id = v_org
   for update;
  if not found then
    raise exception 'forbidden: result not in org';
  end if;
  if v_status_existing is distinct from 'needs_review' then
    raise exception 'conflict: result not awaiting review';
  end if;

  perform 1 from public.cameras c
   where c.id = v_camera and c.organization_id = v_org for update;
  if not found then
    raise exception 'conflict: result source camera unavailable';
  end if;
  select r.id into v_room from public.rooms r
   where r.organization_id = v_org and r.id = v_room
     and lower(r.name) not in ('unassigned', 'receiving') for update;
  if not found then
    raise exception 'conflict: result source room unavailable';
  end if;
  if jsonb_typeof(coalesce(v_pending, '[]'::jsonb)) <> 'array' then
    raise exception 'invalid: approval items must be an array';
  end if;

  for v_d in
    select value from jsonb_array_elements(coalesce(v_pending, '[]'::jsonb))
     order by value->>'inventory_item_id'
  loop
    begin
      v_item := nullif(v_d->>'inventory_item_id', '')::uuid;
      v_qty := nullif(v_d->>'quantity', '')::integer;
    exception when others then
      raise exception 'invalid: approval item requires a valid inventory item and quantity';
    end;
    if v_item is null or v_qty is null or v_qty = 0
       or abs(v_qty::bigint) > 1000000 then
      raise exception 'invalid: approval item requires a non-zero quantity';
    end if;
    perform 1 from public.inventory_items ii
     where ii.id = v_item and ii.organization_id = v_org
       and ii.room_id = v_room and ii.removed_at is null for update;
    if not found then
      raise exception 'forbidden: inventory item not in source room';
    end if;
  end loop;

  if exists (
    select 1
      from jsonb_array_elements(coalesce(v_pending, '[]'::jsonb)) entry(value)
     group by (entry.value->>'inventory_item_id')::uuid
    having min(sign((entry.value->>'quantity')::integer))
       <> max(sign((entry.value->>'quantity')::integer))
  ) then
    raise exception 'conflict: opposing changes for one inventory item';
  end if;
  if exists (
    select 1
      from jsonb_array_elements(coalesce(v_pending, '[]'::jsonb)) entry(value)
      join public.inventory_items ii
        on ii.id = (entry.value->>'inventory_item_id')::uuid
     group by ii.id, ii.quantity_on_hand
    having ii.quantity_on_hand::bigint
      + sum((entry.value->>'quantity')::integer)::bigint < 0
  ) then
    raise exception 'conflict: removal exceeds quantity on hand';
  end if;

  for v_item, v_qty in
    select (entry.value->>'inventory_item_id')::uuid,
           sum((entry.value->>'quantity')::integer)::integer
      from jsonb_array_elements(coalesce(v_pending, '[]'::jsonb)) entry(value)
     group by (entry.value->>'inventory_item_id')::uuid
     order by (entry.value->>'inventory_item_id')::uuid
  loop
    v_change := public.apply_inventory_change(
      v_org, v_item, v_qty, 'camera', null::uuid,
      jsonb_build_object(
        'kind', 'vision_verified', 'camera_id', v_camera, 'room_id', v_room,
        'inference_result_id', p_result
      )::text,
      auth.uid()
    );
    update public.inventory_changes set inference_result_id = p_result where id = v_change;
  end loop;

  update public.inference_results
     set status = 'approved', pending_deltas = null,
         reviewed_by = auth.uid(), reviewed_at = now()
   where id = p_result;
end;
$$;

revoke execute on function public.approve_inference_result(uuid)
  from public, anon;
grant execute on function public.approve_inference_result(uuid)
  to authenticated;

create or replace function public.approve_inference_result_items(
  p_result uuid,
  p_items jsonb
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_org uuid := public.current_organization_id();
  v_camera uuid;
  v_room uuid;
  v_status_existing text;
  v_pending jsonb;
  v_d jsonb;
  v_original jsonb;
  v_item uuid;
  v_original_item uuid;
  v_qty integer;
  v_original_qty integer;
  v_source_index integer;
  v_change uuid;
begin
  if public.role_has_capability(auth.uid(), 'vision.accept') is not true then
    raise exception 'forbidden: capability';
  end if;
  select ir.camera_id, ir.source_room_id, ir.status, ir.pending_deltas
    into v_camera, v_room, v_status_existing, v_pending
    from public.inference_results ir
   where ir.id = p_result and ir.organization_id = v_org for update;
  if not found then raise exception 'forbidden: result not in org'; end if;
  if v_status_existing is distinct from 'needs_review' then
    raise exception 'conflict: result not awaiting review';
  end if;

  perform 1 from public.cameras c
   where c.id = v_camera and c.organization_id = v_org for update;
  if not found then raise exception 'conflict: result source camera unavailable'; end if;
  select r.id into v_room from public.rooms r
   where r.organization_id = v_org and r.id = v_room
     and lower(r.name) not in ('unassigned', 'receiving') for update;
  if not found then raise exception 'conflict: result source room unavailable'; end if;

  if jsonb_typeof(coalesce(v_pending, '[]'::jsonb)) <> 'array'
     or p_items is null or jsonb_typeof(p_items) <> 'array' then
    raise exception 'invalid: approval items must be an array';
  end if;
  if jsonb_array_length(p_items) = 0
     or jsonb_array_length(p_items) <> jsonb_array_length(v_pending) then
    raise exception 'invalid: approval must include exactly one edit per detected item';
  end if;

  for v_d in
    select value from jsonb_array_elements(p_items)
     order by value->>'source_index'
  loop
    begin
      v_source_index := nullif(v_d->>'source_index', '')::integer;
      v_item := nullif(v_d->>'inventory_item_id', '')::uuid;
      v_qty := nullif(v_d->>'quantity', '')::integer;
    exception when others then
      raise exception
        'invalid: approval item requires a valid source index, inventory item, and quantity';
    end;
    if v_source_index is null or v_source_index < 0 or v_source_index > 499
       or v_item is null or v_qty is null or v_qty = 0
       or abs(v_qty::bigint) > 1000000 then
      raise exception 'invalid: approval item requires a non-zero quantity';
    end if;
    if (
      select count(*) from jsonb_array_elements(p_items) submitted(value)
       where nullif(value->>'source_index', '')::integer = v_source_index
    ) <> 1 then
      raise exception 'invalid: each detected item must be edited exactly once';
    end if;
    if (
      select count(*) from jsonb_array_elements(v_pending) pending(value)
       where nullif(value->>'source_index', '')::integer = v_source_index
    ) <> 1 then
      raise exception 'invalid: submitted edit does not match one pending detection';
    end if;
    select value into v_original from jsonb_array_elements(v_pending) pending(value)
     where nullif(value->>'source_index', '')::integer = v_source_index;
    begin
      if nullif(v_original->>'source_index', '')::integer is distinct from v_source_index then
        raise exception 'invalid: pending detection index mismatch';
      end if;
      v_original_item := nullif(v_original->>'inventory_item_id', '')::uuid;
      v_original_qty := nullif(v_original->>'quantity', '')::integer;
    exception when others then
      raise exception 'invalid: pending detection is malformed';
    end;
    if v_original_qty is null or v_original_qty = 0
       or sign(v_original_qty) is distinct from sign(v_qty) then
      raise exception 'invalid: approval cannot reverse the detected direction';
    end if;
    if v_original_item is not null and v_item is distinct from v_original_item then
      raise exception 'invalid: a resolved detection cannot be changed to another item';
    end if;
    perform 1 from public.inventory_items ii
     where ii.id = v_item and ii.organization_id = v_org
       and ii.room_id = v_room and ii.removed_at is null for update;
    if not found then raise exception 'forbidden: inventory item not in source room'; end if;
  end loop;

  if exists (
    select 1 from jsonb_array_elements(p_items) entry(value)
     group by (entry.value->>'inventory_item_id')::uuid
    having min(sign((entry.value->>'quantity')::integer))
       <> max(sign((entry.value->>'quantity')::integer))
  ) then
    raise exception 'conflict: opposing changes for one inventory item';
  end if;
  if exists (
    select 1 from jsonb_array_elements(p_items) entry(value)
      join public.inventory_items ii
        on ii.id = (entry.value->>'inventory_item_id')::uuid
     group by ii.id, ii.quantity_on_hand
    having ii.quantity_on_hand::bigint
      + sum((entry.value->>'quantity')::integer)::bigint < 0
  ) then
    raise exception 'conflict: removal exceeds quantity on hand';
  end if;

  for v_item, v_qty in
    select (entry.value->>'inventory_item_id')::uuid,
           sum((entry.value->>'quantity')::integer)::integer
      from jsonb_array_elements(p_items) entry(value)
     group by (entry.value->>'inventory_item_id')::uuid
     order by (entry.value->>'inventory_item_id')::uuid
  loop
    v_change := public.apply_inventory_change(
      v_org, v_item, v_qty, 'camera', null::uuid,
      jsonb_build_object(
        'kind', 'vision_verified', 'camera_id', v_camera, 'room_id', v_room,
        'inference_result_id', p_result
      )::text,
      auth.uid()
    );
    update public.inventory_changes set inference_result_id = p_result where id = v_change;
  end loop;

  update public.inference_results
     set status = 'approved', pending_deltas = null,
         reviewed_by = auth.uid(), reviewed_at = now()
   where id = p_result;
end;
$$;

revoke execute on function public.approve_inference_result_items(uuid, jsonb)
  from public, anon;
grant execute on function public.approve_inference_result_items(uuid, jsonb)
  to authenticated;

notify pgrst, 'reload schema';
