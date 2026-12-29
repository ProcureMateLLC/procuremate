-- 0106: write-safety contract — model confidence alone never auto-writes inventory.
--
-- Until now apply_inference_result auto-applied a delta when the model's
-- self-reported confidence cleared the org's `vision.confidence_high_threshold`
-- (the `v_conf >= v_high` branch). That is unsafe for a VLM/Roboflow result: a
-- model's self-reported confidence is NOT a calibrated detector probability — a
-- hallucinated-but-confident detection passes the same gate as a real one, and
-- a single frame cannot establish event *direction* (brought-in vs taken-out).
--
-- New policy (the "vision can propose, only corroboration writes" contract):
--   * Auto-apply a delta ONLY when the agent corroborated it — user_confirmed=true
--     (before/after frame agreement) AND it resolves to a known, unambiguous,
--     strongly-matched org item.
--   * Everything else — high model confidence included — routes to needs_review.
--   * Confidence is retained on the delta (stored in pending_deltas) purely as
--     review-ordering metadata; it no longer grants a write.
--
-- This is a CREATE OR REPLACE of the function body only — no schema change. The
-- catalog matching (0093), trigram floor + observability warnings (0095), per-org
-- idempotency, and per-delta subtransaction isolation are all preserved verbatim.
-- The `v_conf`/`v_high` confidence-threshold machinery is removed because it no
-- longer gates anything.
--
-- Grants: apply_inference_result is service-role-only since 0104 (the agent
-- ingestion route is the sole caller). Re-asserted explicitly here so this
-- redefinition cannot silently widen the surface.

create or replace function public.apply_inference_result(p_result uuid)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_is_service boolean := auth.role() = 'service_role';
  v_org uuid;
  v_status_existing text;
  c_strong constant numeric := 0.6;  -- min catalog score to allow auto-apply of a matched delta
  v_status text := 'approved';
  v_deltas jsonb;
  v_d jsonb;
  v_item uuid;
  v_qty integer;
  v_user_conf boolean;
  v_class text;
  v_from_match boolean;
  v_match_score numeric;
  v_match_ambig boolean;
  v_pending jsonb := '[]'::jsonb;
  v_change uuid;
  v_removed timestamptz;
begin
  if v_is_service then
    select organization_id, deltas, status into v_org, v_deltas, v_status_existing
      from inference_results where id = p_result;
    if v_org is null then
      raise exception 'not found: inference result';
    end if;
  else
    v_org := current_organization_id();
    if role_has_capability(auth.uid(), 'vision.accept') is not true then
      raise exception 'forbidden: capability';
    end if;
    select deltas, status into v_deltas, v_status_existing
      from inference_results where id = p_result and organization_id = v_org;
    if not found then
      raise exception 'forbidden: result not in org';
    end if;
  end if;

  -- Idempotency: gate a result exactly once (see 0088 for the full rationale).
  if v_status_existing is distinct from 'pending'
     or exists (select 1 from inventory_changes where inference_result_id = p_result) then
    return;
  end if;

  for v_d in select * from jsonb_array_elements(coalesce(v_deltas, '[]'::jsonb))
  loop
    v_from_match := false;
    v_match_score := null;
    v_match_ambig := false;
    begin
      v_item := nullif(v_d->>'inventory_item_id', '')::uuid;
      v_qty  := nullif(v_d->>'quantity', '')::integer;
      v_user_conf := coalesce((v_d->>'user_confirmed')::boolean, false);
      v_class := nullif(v_d->>'class_name', '');
    exception when others then
      -- A malformed delta is never normal — surface it, then route to review.
      raise warning 'apply_inference_result %: delta parse failed: %', p_result, sqlerrm;
      v_status := 'needs_review';
      v_pending := v_pending || v_d;
      continue;
    end;

    -- Catalog matching: the agent posts inventory_item_id=null + a class_name.
    -- Resolve it to one org item; attach the suggestion (and, when unambiguous,
    -- the item_id) to the delta so the review UI shows the match and a one-click
    -- approve can apply it.
    if v_item is null and v_class is not null then
      select item_id, score, ambiguous
        into v_item, v_match_score, v_match_ambig
        from match_inventory_item(v_org, v_class);
      if v_item is not null then
        v_from_match := true;
        v_d := v_d || jsonb_build_object(
          'matched', true,
          'match_score', v_match_score,
          'match_ambiguous', v_match_ambig
        );
        if not v_match_ambig then
          v_d := jsonb_set(v_d, '{inventory_item_id}', to_jsonb(v_item::text));
        else
          v_item := null;
        end if;
      end if;
    end if;

    -- Unmapped class or a missing/zero quantity can't auto-apply -> review.
    if v_item is null or v_qty is null or v_qty = 0 then
      v_status := 'needs_review';
      v_pending := v_pending || v_d;
      continue;
    end if;

    select removed_at into v_removed
      from inventory_items where id = v_item and organization_id = v_org;
    if not found or v_removed is not null then
      v_status := 'needs_review';
      v_pending := v_pending || v_d;
      continue;
    end if;

    -- A delta resolved by *catalog matching* may only auto-apply on a strong,
    -- unambiguous match. A weak match falls to review even when corroborated.
    if v_from_match and (v_match_ambig or coalesce(v_match_score, 0) < c_strong) then
      v_status := 'needs_review';
      v_pending := v_pending || v_d;
      continue;
    end if;

    -- Write-safety contract: ONLY an agent-corroborated delta (before/after
    -- agreement -> user_confirmed) auto-applies. Model confidence alone, however
    -- high, never writes — it routes to needs_review for a human decision.
    if v_user_conf then
      begin
        v_change := apply_inventory_change(
          v_org, v_item, v_qty, 'camera', null::uuid,
          jsonb_build_object('kind', 'vision_verified', 'inference_result_id', p_result)::text,
          case when v_is_service then null else auth.uid() end
        );
        update inventory_changes set inference_result_id = p_result where id = v_change;
      exception when others then
        raise warning 'apply_inference_result %: verified apply failed: %', p_result, sqlerrm;
        v_status := 'needs_review';
        v_pending := v_pending || v_d;
      end;
    else
      v_status := 'needs_review';
      v_pending := v_pending || v_d;
    end if;
  end loop;

  update inference_results
     set status = v_status,
         pending_deltas = case when v_status = 'needs_review' then v_pending else null end,
         reviewed_by = case when v_is_service then reviewed_by else auth.uid() end,
         reviewed_at = case when v_is_service then reviewed_at else now() end
   where id = p_result;
end $$;

-- apply_inference_result is service-role-only since 0104 (agent ingest is the
-- sole caller). Re-assert so this redefinition cannot widen the surface.
revoke execute on function public.apply_inference_result(uuid) from public, anon, authenticated;
grant execute on function public.apply_inference_result(uuid) to service_role;

notify pgrst, 'reload schema';
