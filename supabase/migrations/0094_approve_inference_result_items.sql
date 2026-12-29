-- 0094: reviewer-resolved approval for agent inference results (Phase 2.4).
--
-- approve_inference_result(p_result) applies the pending_deltas AS-IS — which
-- works when catalog matching (0093) already bound every delta to an item. But an
-- UNMATCHED or AMBIGUOUS delta carries no inventory_item_id, so that path silently
-- skips it and the reviewer has no way to map it. This RPC closes that loop: the
-- reviewer picks the right item (and may correct the quantity) and approves, and
-- we apply exactly the items they confirmed.
--
-- Human-only: gated on the vision.accept capability and org scope, like the human
-- branch of apply_inference_result / approve_inference_result. Idempotent via the
-- status='needs_review' guard (once approved/rejected the row no longer matches).

create or replace function public.approve_inference_result_items(p_result uuid, p_items jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := current_organization_id();
  v_d jsonb;
  v_item uuid;
  v_qty integer;
  v_change uuid;
  v_removed timestamptz;
begin
  if role_has_capability(auth.uid(), 'vision.accept') is not true then
    raise exception 'forbidden: capability';
  end if;

  perform 1 from inference_results
   where id = p_result and organization_id = v_org and status = 'needs_review';
  if not found then
    raise exception 'forbidden: result not in org or not awaiting review';
  end if;

  -- Apply each reviewer-confirmed delta. Each is validated against THIS org and
  -- skipped (not aborted) if the item is missing/removed or the qty is unusable —
  -- a bad single row must not roll back the others.
  for v_d in select * from jsonb_array_elements(coalesce(p_items, '[]'::jsonb))
  loop
    v_item := nullif(v_d->>'inventory_item_id', '')::uuid;
    v_qty  := nullif(v_d->>'quantity', '')::integer;
    if v_item is null or v_qty is null or v_qty = 0 then
      continue;
    end if;
    select removed_at into v_removed
      from inventory_items where id = v_item and organization_id = v_org;
    if not found or v_removed is not null then
      continue;
    end if;
    v_change := apply_inventory_change(
      v_org, v_item, v_qty, 'camera', null::uuid,
      jsonb_build_object('kind', 'vision_verified', 'inference_result_id', p_result)::text,
      auth.uid()
    );
    update inventory_changes set inference_result_id = p_result where id = v_change;
  end loop;

  update inference_results
     set status = 'approved', pending_deltas = null,
         reviewed_by = auth.uid(), reviewed_at = now()
   where id = p_result;
end $$;

revoke execute on function public.approve_inference_result_items(uuid, jsonb) from public, anon;
grant execute on function public.approve_inference_result_items(uuid, jsonb) to authenticated;

notify pgrst, 'reload schema';
