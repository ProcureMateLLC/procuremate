-- 0092: human review actions for agent inference results.
--
-- apply_inference_result routes below-threshold deltas to status='needs_review'
-- with pending_deltas, but there was no way for a reviewer to APPROVE them. These
-- two RPCs complete the human-in-the-loop the gate was ported to preserve:
--   * approve_inference_result — apply the pending deltas (reviewer confirms),
--     mark approved, stamp the reviewer. Idempotent (re-approve no-ops once the
--     row leaves 'needs_review').
--   * reject_inference_result — discard the pending deltas, mark rejected.
-- Both are human-gated on the `vision.accept` capability and org-scoped, mirroring
-- the human branch of accept_vision_detection / apply_inference_result.

create or replace function public.approve_inference_result(p_result uuid)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := current_organization_id();
  v_pending jsonb;
  v_d jsonb;
  v_item uuid;
  v_qty integer;
  v_change uuid;
  v_removed timestamptz;
begin
  if role_has_capability(auth.uid(), 'vision.accept') is not true then
    raise exception 'forbidden: capability';
  end if;
  select pending_deltas into v_pending
    from inference_results
   where id = p_result and organization_id = v_org and status = 'needs_review';
  if not found then
    raise exception 'forbidden: result not in org or not awaiting review';
  end if;
  -- Idempotency is provided by the `status = 'needs_review'` filter above: once
  -- approved/rejected the row no longer matches, so a re-approve raises. We must
  -- NOT short-circuit on "inventory_changes already exists for this result" — a
  -- mixed result can have a high-confidence delta auto-applied at ingest (which
  -- creates such a row) AND a below-threshold delta still in pending_deltas; that
  -- short-circuit would silently drop the reviewer-approved pending delta. The
  -- pending_deltas are by definition the not-yet-applied subset, so apply them.

  for v_d in select * from jsonb_array_elements(coalesce(v_pending, '[]'::jsonb))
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

create or replace function public.reject_inference_result(p_result uuid)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := current_organization_id();
begin
  if role_has_capability(auth.uid(), 'vision.accept') is not true then
    raise exception 'forbidden: capability';
  end if;
  update inference_results
     set status = 'rejected', pending_deltas = null,
         reviewed_by = auth.uid(), reviewed_at = now()
   where id = p_result and organization_id = v_org and status = 'needs_review';
  if not found then
    raise exception 'forbidden: result not in org or not awaiting review';
  end if;
end $$;

revoke execute on function public.approve_inference_result(uuid) from public, anon;
revoke execute on function public.reject_inference_result(uuid) from public, anon;
grant execute on function public.approve_inference_result(uuid) to authenticated;
grant execute on function public.reject_inference_result(uuid) to authenticated;

notify pgrst, 'reload schema';
