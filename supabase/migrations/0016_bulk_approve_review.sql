-- =============================================================================
-- approve_high_confidence_events: bulk-approve all needs_review camera_events
-- whose ai_confidence >= the supplied threshold, applying their detected
-- inventory deltas. Powers the "Approve all high-confidence" button on /review.
--
-- Defense-in-depth: enforces tenant guard (p_org must match caller's session)
-- and re-uses apply_inventory_change so RLS is honoured per row.
-- =============================================================================

create or replace function public.approve_high_confidence_events(
  p_org uuid,
  p_min_confidence numeric default 0.85
)
returns table (
  event_id uuid,
  changes_applied integer
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_event record;
  v_change jsonb;
  v_inv_id uuid;
  v_delta integer;
  v_applied integer;
  v_actor uuid := auth.uid();
begin
  if current_organization_id() <> p_org then
    raise exception 'forbidden';
  end if;
  if p_min_confidence is null or p_min_confidence < 0 or p_min_confidence > 1 then
    raise exception 'p_min_confidence must be between 0 and 1';
  end if;

  for v_event in
    select id, ai_raw_response, ai_confidence
      from public.camera_events
     where organization_id = p_org
       and status = 'needs_review'
       and coalesce(ai_confidence, 0) >= p_min_confidence
     order by triggered_at asc
  loop
    v_applied := 0;
    if v_event.ai_raw_response is not null
       and jsonb_typeof(v_event.ai_raw_response -> 'changes') = 'array' then
      for v_change in
        select value from jsonb_array_elements(v_event.ai_raw_response -> 'changes')
      loop
        if (v_change ->> 'matched_inventory_item') is null
           or v_change ->> 'matched_inventory_item' = 'unknown' then
          continue;
        end if;

        select id into v_inv_id
          from public.inventory_items
         where organization_id = p_org
           and display_name = v_change ->> 'matched_inventory_item'
         limit 1;
        if v_inv_id is null then continue; end if;

        v_delta := coalesce((v_change ->> 'quantity')::int, 0);
        if (v_change ->> 'action') = 'removed' then
          v_delta := -abs(v_delta);
        else
          v_delta := abs(v_delta);
        end if;
        if v_delta = 0 then continue; end if;

        perform public.apply_inventory_change(
          p_org         => p_org,
          p_item        => v_inv_id,
          p_delta       => v_delta,
          p_source      => 'camera'::public.inventory_change_source_t,
          p_camera_event => v_event.id,
          p_notes       => v_change ->> 'notes',
          p_user        => v_actor
        );
        v_applied := v_applied + 1;
      end loop;
    end if;

    update public.camera_events
       set status = 'approved',
           reviewed_by = v_actor,
           reviewed_at = now()
     where id = v_event.id
       and organization_id = p_org;

    event_id := v_event.id;
    changes_applied := v_applied;
    return next;
  end loop;
end;
$$;

revoke execute on function public.approve_high_confidence_events(uuid, numeric)
  from public, anon;
grant execute on function public.approve_high_confidence_events(uuid, numeric)
  to authenticated, service_role;
