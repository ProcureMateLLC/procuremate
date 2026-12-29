-- 0095: catalog-match score floor + gate observability (review-sweep follow-ups).
--
-- Two refinements to the Phase 2 gate from the pre-merge adversarial sweep, both
-- CREATE OR REPLACE (idempotent, no schema change):
--
-- 1. match_inventory_item: a trigram candidate is admitted by `LIKE '%norm%' OR
--    similarity >= 0.25`, so a short detected token can SUBSTRING-match a long
--    catalog name at ~0.05 similarity and surface as a bogus "matched · 5%"
--    one-click suggestion. Add a floor: a tier-3 (trigram) match below 0.15 is
--    treated as NO match (left for the reviewer's picker). Exact (1.0) and
--    canonical (0.95) tiers are unaffected.
--
-- 2. apply_inference_result: the per-delta `exception when others` blocks route a
--    failed delta to needs_review with zero diagnostics, so a real apply bug is
--    indistinguishable from a low-confidence detection. Add `raise warning` (with
--    SQLERRM) inside each so failures reach the logs while the per-delta isolation
--    (one bad delta never aborts the batch) is preserved.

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
  c_floor constant numeric := 0.15;  -- min trigram similarity to bind a suggestion
begin
  item_id := null;
  score := 0;
  ambiguous := false;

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

  -- Tier 3: trigram similarity (reuses the lower(display_name) gin_trgm index).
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
    return;
  end if;
  -- Floor out near-zero substring-only matches so the reviewer isn't shown junk.
  if v_top < c_floor then
    item_id := null;
    score := 0;
    return;
  end if;
  score := v_top;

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

create or replace function public.apply_inference_result(p_result uuid)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_is_service boolean := auth.role() = 'service_role';
  v_org uuid;
  v_status_existing text;
  v_high numeric;
  c_strong constant numeric := 0.6;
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
      -- A malformed delta is never normal — surface it, then route to review.
      raise warning 'apply_inference_result %: delta parse failed: %', p_result, sqlerrm;
      v_status := 'needs_review';
      v_pending := v_pending || v_d;
      continue;
    end;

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
        raise warning 'apply_inference_result %: high-confidence apply failed: %', p_result, sqlerrm;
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

revoke execute on function public.apply_inference_result(uuid) from public, anon;
grant execute on function public.apply_inference_result(uuid) to authenticated, service_role;

notify pgrst, 'reload schema';
