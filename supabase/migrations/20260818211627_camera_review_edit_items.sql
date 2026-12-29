-- Let a human reviewer confirm the inventory changes that actually happened,
-- rather than forcing an exact one-for-one copy of the vision model's output.
--
-- Existing detections retain their immutable source_index. Omitting one marks it
-- as a hallucination. A row with source_index = null is a reviewer-added missed
-- change. Everything is still applied atomically inside this capability-gated,
-- organization-scoped function.
--
-- Reversible: yes — restore the 20260811173958 function definition.
-- Safe on live tables: yes — CREATE OR REPLACE FUNCTION does not rewrite data.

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
  v_seen_source_indexes integer[] := array[]::integer[];
  v_change uuid;
  v_class text;
  v_canonical uuid;
begin
  if public.role_has_capability(auth.uid(), 'vision.accept') is not true then
    raise exception 'forbidden: capability';
  end if;

  select ir.camera_id, ir.source_room_id, ir.status, ir.pending_deltas
    into v_camera, v_room, v_status_existing, v_pending
    from public.inference_results ir
   where ir.id = p_result and ir.organization_id = v_org
   for update;
  if not found then raise exception 'forbidden: result not in org'; end if;
  if v_status_existing is distinct from 'needs_review' then
    raise exception 'conflict: result not awaiting review';
  end if;

  perform 1
    from public.cameras c
   where c.id = v_camera and c.organization_id = v_org
   for update;
  if not found then raise exception 'conflict: result source camera unavailable'; end if;

  select r.id
    into v_room
    from public.rooms r
   where r.organization_id = v_org
     and r.id = v_room
     and lower(r.name) not in ('unassigned', 'receiving')
   for update;
  if not found then raise exception 'conflict: result source room unavailable'; end if;

  if jsonb_typeof(coalesce(v_pending, '[]'::jsonb)) <> 'array'
     or p_items is null
     or jsonb_typeof(p_items) <> 'array' then
    raise exception 'invalid: approval items must be an array';
  end if;
  if jsonb_array_length(p_items) = 0 then
    raise exception 'invalid: approval must include at least one inventory change';
  end if;
  if jsonb_array_length(p_items) > 500 then
    raise exception 'invalid: approval has too many inventory changes';
  end if;

  for v_d in
    select value
      from jsonb_array_elements(p_items)
  loop
    if jsonb_typeof(v_d) <> 'object' then
      raise exception 'invalid: approval item must be an object';
    end if;

    begin
      v_source_index := case
        when not (v_d ? 'source_index') or jsonb_typeof(v_d->'source_index') = 'null'
          then null
        else nullif(v_d->>'source_index', '')::integer
      end;
      v_item := nullif(v_d->>'inventory_item_id', '')::uuid;
      v_qty := nullif(v_d->>'quantity', '')::integer;
    exception when others then
      raise exception
        'invalid: approval item requires a valid source index, inventory item, and quantity';
    end;

    if v_item is null
       or v_qty is null
       or v_qty = 0
       or abs(v_qty::bigint) > 1000000 then
      raise exception 'invalid: approval item requires a non-zero quantity';
    end if;

    if v_source_index is not null then
      if v_source_index < 0 or v_source_index > 499 then
        raise exception 'invalid: approval source index is out of range';
      end if;
      if v_source_index = any(v_seen_source_indexes) then
        raise exception 'invalid: each detected item may be edited at most once';
      end if;
      v_seen_source_indexes := array_append(v_seen_source_indexes, v_source_index);

      select pending.value
        into v_original
        from jsonb_array_elements(v_pending) pending(value)
       where nullif(pending.value->>'source_index', '')::integer = v_source_index;
      if not found then
        raise exception 'invalid: submitted edit does not match one pending detection';
      end if;

      begin
        v_original_item := nullif(v_original->>'inventory_item_id', '')::uuid;
        v_original_qty := nullif(v_original->>'quantity', '')::integer;
      exception when others then
        raise exception 'invalid: pending detection is malformed';
      end;
      if v_original_qty is null
         or v_original_qty = 0
         or sign(v_original_qty) is distinct from sign(v_qty) then
        raise exception 'invalid: approval cannot reverse the detected direction';
      end if;
      if v_original_item is not null and v_item is distinct from v_original_item then
        raise exception 'invalid: a resolved detection cannot be changed to another item';
      end if;
    end if;

    perform 1
      from public.inventory_items ii
     where ii.id = v_item
       and ii.organization_id = v_org
       and ii.room_id = v_room
       and ii.removed_at is null
     for update;
    if not found then raise exception 'forbidden: inventory item not in source room'; end if;
  end loop;

  if exists (
    select 1
      from jsonb_array_elements(p_items) entry(value)
     group by (entry.value->>'inventory_item_id')::uuid
    having min(sign((entry.value->>'quantity')::integer))
       <> max(sign((entry.value->>'quantity')::integer))
  ) then
    raise exception 'conflict: opposing changes for one inventory item';
  end if;

  if exists (
    select 1
      from jsonb_array_elements(p_items) entry(value)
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
        'reviewer_edited', true
      )::text,
      auth.uid()
    );
    update public.inventory_changes
       set inference_result_id = p_result
     where id = v_change;
  end loop;

  -- Keep the existing reviewer-learning loop for retained detections. A
  -- reviewer-added row has no model label to learn, so it is skipped.
  for v_d in
    select value
      from jsonb_array_elements(p_items)
     where jsonb_typeof(value->'source_index') <> 'null'
     order by value->>'source_index'
  loop
    v_source_index := nullif(v_d->>'source_index', '')::integer;
    v_item := nullif(v_d->>'inventory_item_id', '')::uuid;
    select pending.value
      into v_original
      from jsonb_array_elements(v_pending) pending(value)
     where nullif(pending.value->>'source_index', '')::integer = v_source_index;
    if nullif(v_original->>'inventory_item_id', '') is not null then
      continue;
    end if;
    v_class := nullif(btrim(v_original->>'class_name'), '');
    if v_class is null then
      continue;
    end if;
    select ii.canonical_item_id
      into v_canonical
      from public.inventory_items ii
     where ii.id = v_item and ii.organization_id = v_org;
    if v_canonical is null then
      continue;
    end if;
    insert into public.org_item_aliases
      (organization_id, canonical_item_id, alias, source, created_by)
    values (v_org, v_canonical, v_class, 'camera_review', auth.uid())
    on conflict do nothing;
  end loop;

  update public.inference_results
     set status = 'approved',
         pending_deltas = null,
         reviewed_by = auth.uid(),
         reviewed_at = now()
   where id = p_result;
end;
$$;

revoke execute on function public.approve_inference_result_items(uuid, jsonb)
  from public, anon;
grant execute on function public.approve_inference_result_items(uuid, jsonb)
  to authenticated;

notify pgrst, 'reload schema';
