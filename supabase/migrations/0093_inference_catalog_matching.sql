-- 0093: catalog matching for agent inference results (Phase 2, slice 1).
--
-- The on-site agent detects a product *name* (class_name) but never knows the
-- org's catalog, so it posts every delta with inventory_item_id=null — which made
-- apply_inference_result route EVERYTHING to human review. This wires server-side
-- catalog matching INTO the gate: a detected name is resolved to a single org
-- inventory_items.id so an unambiguous, high-confidence detection can auto-apply,
-- and the rest carry a pre-filled suggestion the reviewer confirms with one click.
--
-- Safety (per the vision handoff — "never auto-write without a single unambiguous
-- match"): a *matched* delta only auto-applies when the match is STRONG and
-- UNAMBIGUOUS *and* model confidence clears the org threshold. A weak/ambiguous
-- match is never auto-written — it falls to review with the best guess attached.
-- Deltas that arrive WITH an explicit inventory_item_id (e.g. a future on-device
-- resolver, or the webcam path) keep the original gate behavior unchanged.

-- ---------------------------------------------------------------------------
-- match_inventory_item — resolve a detected name to one org item.
-- Tiers (first hit wins): exact display_name → canonical name/alias → trigram.
-- Returns the best candidate's id, a [0,1] score, and whether a near-equal
-- runner-up makes the choice ambiguous. SECURITY DEFINER (it reads across the
-- org's catalog) but org-guarded: a non-service caller may only match within its
-- own org, so it can never enumerate another tenant's item names/ids.
-- ---------------------------------------------------------------------------
create or replace function public.match_inventory_item(
  p_org uuid,
  p_name text,
  out item_id uuid,
  out score numeric,
  out ambiguous boolean
) language plpgsql stable security definer set search_path = public as $$
declare
  v_norm text := btrim(lower(coalesce(p_name, '')));
  v_exact_count int;
  v_canon uuid;
  v_canon_count int;
  v_top numeric;
  v_second numeric;
begin
  item_id := null;
  score := 0;
  ambiguous := false;

  -- Tenant guard: a human caller may only match within its own org (service-role
  -- ingest passes the org resolved from the result row). See the SECURITY DEFINER
  -- RPC tenant-guard pattern.
  if auth.role() <> 'service_role' and p_org is distinct from current_organization_id() then
    raise exception 'forbidden: org mismatch';
  end if;

  if v_norm = '' then
    return;
  end if;

  -- Tier 1: exact (case-insensitive) display_name match.
  select count(*) into v_exact_count
    from inventory_items
   where organization_id = p_org and removed_at is null
     and lower(display_name) = v_norm;
  if v_exact_count = 1 then
    select id into item_id
      from inventory_items
     where organization_id = p_org and removed_at is null and lower(display_name) = v_norm;
    score := 1.0;
    return;
  elsif v_exact_count > 1 then
    -- The name is exact but duplicated across items — can't pick one.
    score := 1.0;
    ambiguous := true;
    return;
  end if;

  -- Tier 2: canonical name / alias → the single org item carrying that canonical.
  select c.id into v_canon
    from canonical_items c
   where lower(c.canonical_name) = v_norm
      or v_norm = any (select lower(a) from unnest(c.alt_names) a)
   limit 1;
  if v_canon is not null then
    select count(*) into v_canon_count
      from inventory_items
     where organization_id = p_org and removed_at is null and canonical_item_id = v_canon;
    if v_canon_count = 1 then
      select id into item_id
        from inventory_items
       where organization_id = p_org and removed_at is null and canonical_item_id = v_canon;
      score := 0.95;
      return;
    elsif v_canon_count > 1 then
      score := 0.95;
      ambiguous := true;
      return;
    end if;
  end if;

  -- Tier 3: trigram similarity (reuses the lower(display_name) gin_trgm index from
  -- 0075). Same substring-OR-similarity>=0.25 candidate rule as search_inventory_fuzzy.
  select id, sim into item_id, v_top from (
    select id, similarity(lower(display_name), v_norm) as sim
      from inventory_items
     where organization_id = p_org and removed_at is null
       and (lower(display_name) like '%' || v_norm || '%'
            or similarity(lower(display_name), v_norm) >= 0.25)
     order by sim desc, quantity_on_hand desc
     limit 1
  ) t;
  if item_id is null then
    return;  -- no candidate; score stays 0
  end if;
  score := v_top;

  -- Ambiguous when a different item is within 0.05 similarity of the top.
  select max(sim) into v_second from (
    select similarity(lower(display_name), v_norm) as sim
      from inventory_items
     where organization_id = p_org and removed_at is null and id <> item_id
       and (lower(display_name) like '%' || v_norm || '%'
            or similarity(lower(display_name), v_norm) >= 0.25)
  ) t2;
  if v_second is not null and (v_top - v_second) < 0.05 then
    ambiguous := true;
  end if;
end $$;

revoke execute on function public.match_inventory_item(uuid, text) from public, anon, authenticated;
grant execute on function public.match_inventory_item(uuid, text) to service_role;

-- ---------------------------------------------------------------------------
-- apply_inference_result — re-defined to resolve a null-item delta's class_name
-- to an org item before gating. Everything else is byte-for-byte the ported gate
-- from 0088 (three-tier confidence, per-org threshold, per-delta subtransactions,
-- idempotency, service-vs-human branch).
-- ---------------------------------------------------------------------------
create or replace function public.apply_inference_result(p_result uuid)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_is_service boolean := auth.role() = 'service_role';
  v_org uuid;
  v_status_existing text;
  v_high numeric;
  c_strong constant numeric := 0.6;  -- min catalog score to allow auto-apply of a matched delta
  v_status text := 'approved';
  v_deltas jsonb;
  v_d jsonb;
  v_item uuid;
  v_qty integer;
  v_conf numeric;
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

  v_high := (org_setting(v_org, 'vision.confidence_high_threshold') #>> '{}')::numeric;

  for v_d in select * from jsonb_array_elements(coalesce(v_deltas, '[]'::jsonb))
  loop
    v_from_match := false;
    v_match_score := null;
    v_match_ambig := false;
    begin
      v_item := nullif(v_d->>'inventory_item_id', '')::uuid;
      v_qty  := nullif(v_d->>'quantity', '')::integer;
      v_conf := coalesce((v_d->>'confidence')::numeric, 0);
      v_user_conf := coalesce((v_d->>'user_confirmed')::boolean, false);
      v_class := nullif(v_d->>'class_name', '');
    exception when others then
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
        -- Only bind the id when unambiguous — an ambiguous guess must not become a
        -- one-click approve. Ambiguous matches stay item-less (reviewer picks).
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
    -- unambiguous match. A weak match (or an ambiguous one — though those are
    -- already item-less above) falls to review even at high model confidence.
    if v_from_match and (v_match_ambig or coalesce(v_match_score, 0) < c_strong) then
      v_status := 'needs_review';
      v_pending := v_pending || v_d;
      continue;
    end if;

    if v_conf >= v_high then
      begin
        v_change := apply_inventory_change(
          v_org, v_item, v_qty, 'camera', null::uuid,
          jsonb_build_object('kind', 'vision_high', 'inference_result_id', p_result)::text,
          null
        );
        update inventory_changes set inference_result_id = p_result where id = v_change;
      exception when others then
        v_status := 'needs_review';
        v_pending := v_pending || v_d;
      end;
    elsif v_user_conf then
      begin
        v_change := apply_inventory_change(
          v_org, v_item, v_qty, 'camera', null::uuid,
          jsonb_build_object('kind', 'vision_verified', 'inference_result_id', p_result)::text,
          case when v_is_service then null else auth.uid() end
        );
        update inventory_changes set inference_result_id = p_result where id = v_change;
      exception when others then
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

revoke execute on function public.apply_inference_result(uuid) from public, anon;
grant execute on function public.apply_inference_result(uuid) to authenticated, service_role;

notify pgrst, 'reload schema';
