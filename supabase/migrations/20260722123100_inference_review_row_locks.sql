-- 20260722123100_inference_review_row_locks
-- (Renumbered off 20260722120000 to avoid a version collision with #455's
--  20260722120000_users_unique_email_active.sql now on main.)
--
-- Concurrency hardening for the camera/vision write path (root-cause #2: writes
-- weren't idempotent under concurrency). Each of these RPCs gated on a row's
-- status with a NON-locking SELECT and then applied inventory deltas. Under
-- Postgres READ COMMITTED, two concurrent calls (two staff tapping Approve, a
-- redelivered agent post, a double-submitted review) both read the row as
-- "still pending / not yet applied" in their own snapshots and BOTH apply the
-- delta — silently doubling the count, with no error on either client.
--
-- Fix: take a row lock (SELECT … FOR UPDATE) on the gating row before deciding,
-- exactly as the newer RPCs do (room_qr_consume 20260719120000, the
-- stock-requests lifecycle 20260719140000). The lock serializes concurrent
-- callers: the second blocks until the first commits, then re-reads the now
-- terminal status and no-ops (or raises "not awaiting review") instead of
-- re-applying. The apply_inference_result (0106), approve_inference_result (0092)
-- and approve_inference_result_items (0094) bodies are otherwise byte-for-byte the
-- current definitions (only `for update` added); accept_vision_detection (0067)
-- additionally relocates its idempotency guard and adds a status guard on the
-- human-review branch (see its comment below).
-- Signatures, args, and return types are unchanged — no generated-type regen.

-- ---------------------------------------------------------------------------
-- apply_inference_result — lock the inference_results row before the idempotency
-- gate so a concurrent redelivery of the same result can't both auto-apply.
-- ---------------------------------------------------------------------------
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
      from inference_results where id = p_result
      for update;
    if v_org is null then
      raise exception 'not found: inference result';
    end if;
  else
    v_org := current_organization_id();
    if role_has_capability(auth.uid(), 'vision.accept') is not true then
      raise exception 'forbidden: capability';
    end if;
    select deltas, status into v_deltas, v_status_existing
      from inference_results where id = p_result and organization_id = v_org
      for update;
    if not found then
      raise exception 'forbidden: result not in org';
    end if;
  end if;

  -- Idempotency: gate a result exactly once (see 0088 for the full rationale).
  -- The FOR UPDATE above makes this safe under concurrency — a second caller
  -- blocks until the first commits, then sees the terminal status here.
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

revoke execute on function public.apply_inference_result(uuid) from public, anon, authenticated;
grant execute on function public.apply_inference_result(uuid) to service_role;

-- ---------------------------------------------------------------------------
-- approve_inference_result — lock the row so two concurrent approvals of the
-- same result can't both apply the pending deltas. The status='needs_review'
-- filter + FOR UPDATE means the second caller blocks, then finds the row no
-- longer needs_review and raises "not awaiting review" instead of re-applying.
-- ---------------------------------------------------------------------------
create or replace function public.approve_inference_result(p_result uuid)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := current_organization_id();
  v_status_existing text;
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
  -- Lock the row and read its status so we can distinguish "not in org" (a genuine
  -- error) from "not awaiting review" (the idempotent lost-race case). The review
  -- client keys its silent-success UX on the DISTINCT 'not awaiting review' message,
  -- so a stale/cross-org id must NOT collapse into it.
  select status, pending_deltas into v_status_existing, v_pending
    from inference_results
   where id = p_result and organization_id = v_org
   for update;
  if not found then
    raise exception 'forbidden: result not in org';
  end if;
  if v_status_existing is distinct from 'needs_review' then
    raise exception 'conflict: result not awaiting review';
  end if;
  -- Idempotency is provided by the `status = 'needs_review'` filter above plus the
  -- row lock: once approved/rejected the row no longer matches, so a re-approve
  -- (serialized behind the lock) raises. We must NOT short-circuit on
  -- "inventory_changes already exists for this result" — a mixed result can have a
  -- high-confidence delta auto-applied at ingest (which creates such a row) AND a
  -- below-threshold delta still in pending_deltas; that short-circuit would
  -- silently drop the reviewer-approved pending delta. The pending_deltas are by
  -- definition the not-yet-applied subset, so apply them.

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

revoke execute on function public.approve_inference_result(uuid) from public, anon;
grant execute on function public.approve_inference_result(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- reject_inference_result — redefined here only to split its raised message the
-- same way (0092 raised the ambiguous "not in org or not awaiting review"). Reject
-- is naturally idempotent (one guarded UPDATE, no inventory write); the split lets
-- the review client treat a lost concurrent-reject race as success WITHOUT also
-- swallowing a genuine not-in-org error. FOR UPDATE keeps the read consistent.
-- ---------------------------------------------------------------------------
create or replace function public.reject_inference_result(p_result uuid)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := current_organization_id();
  v_status_existing text;
begin
  if role_has_capability(auth.uid(), 'vision.accept') is not true then
    raise exception 'forbidden: capability';
  end if;
  select status into v_status_existing from inference_results
   where id = p_result and organization_id = v_org
   for update;
  if not found then
    raise exception 'forbidden: result not in org';
  end if;
  if v_status_existing is distinct from 'needs_review' then
    raise exception 'conflict: result not awaiting review';
  end if;
  update inference_results
     set status = 'rejected', pending_deltas = null,
         reviewed_by = auth.uid(), reviewed_at = now()
   where id = p_result;
end $$;

revoke execute on function public.reject_inference_result(uuid) from public, anon;
grant execute on function public.reject_inference_result(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- approve_inference_result_items — same lock as approve_inference_result, on the
-- reviewer-picks-the-items path.
-- ---------------------------------------------------------------------------
create or replace function public.approve_inference_result_items(p_result uuid, p_items jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := current_organization_id();
  v_status_existing text;
  v_d jsonb;
  v_item uuid;
  v_qty integer;
  v_change uuid;
  v_removed timestamptz;
begin
  if role_has_capability(auth.uid(), 'vision.accept') is not true then
    raise exception 'forbidden: capability';
  end if;

  -- Distinct messages: "not in org" (real error) vs "not awaiting review" (the
  -- idempotent lost-race the review client silently absorbs).
  select status into v_status_existing from inference_results
   where id = p_result and organization_id = v_org
   for update;
  if not found then
    raise exception 'forbidden: result not in org';
  end if;
  if v_status_existing is distinct from 'needs_review' then
    raise exception 'conflict: result not awaiting review';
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

-- ---------------------------------------------------------------------------
-- accept_vision_detection — lock the camera_events row in BOTH branches, with a
-- branch-appropriate idempotency guard. The service (ingest) branch keeps its
-- inventory_changes-existence guard (its writer tags rows with camera_event_id).
-- The human review branch previously had neither a lock nor a working guard, so
-- two concurrent reviews of one event could double-apply — and it can't reuse the
-- service guard because apply_inventory_change_v2 writes camera_event_id = NULL.
-- So the human branch locks the row and no-ops when its status is already off
-- 'needs_review' (a prior/concurrent review resolved it). This is a byte-level
-- change beyond a pure lock (guard relocated + human-branch status guard added).
-- ---------------------------------------------------------------------------
create or replace function accept_vision_detection(p_camera_event uuid, p_detections jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_is_service boolean := auth.role() = 'service_role';
  v_org uuid;
  v_status_existing camera_event_status_t;
  v_high numeric;
  v_event_status camera_event_status_t := 'approved';
  v_d jsonb;
  v_item uuid;
  v_qty integer;
  v_conf numeric;
  v_user_conf boolean;
  v_pending jsonb := '[]'::jsonb;
begin
  if v_is_service then
    -- Machine ingest (Roboflow). No auth.uid(): take org from the event row and
    -- lock it so a redelivered ingest serializes behind the first.
    select organization_id into v_org from camera_events where id = p_camera_event
      for update;
    if v_org is null then
      raise exception 'not found: camera event';
    end if;
    -- Service-branch idempotency: the service writer (apply_inventory_change) tags
    -- each change with camera_event_id, so a redelivered ingest whose deltas
    -- already landed is a no-op.
    if exists (select 1 from inventory_changes where camera_event_id = p_camera_event) then
      return;
    end if;
  else
    v_org := current_organization_id();
    if role_has_capability(auth.uid(), 'vision.accept') is not true then
      raise exception 'forbidden: capability';
    end if;
    -- Lock the event row AND read its status so two concurrent reviews of the same
    -- event serialize: the second acquires the lock after the first flipped status
    -- off 'needs_review' and no-ops. The service branch's inventory_changes guard
    -- CANNOT be reused here — the human path writes through apply_inventory_change_v2,
    -- which passes camera_event_id = NULL (0035), so those rows never match this
    -- event id. The event status is the reliable human-path idempotency key.
    select status into v_status_existing from camera_events
      where id = p_camera_event and organization_id = v_org
      for update;
    if not found then
      raise exception 'forbidden: event not in org';
    end if;
    if v_status_existing is distinct from 'needs_review' then
      return;  -- already reviewed/resolved by a prior or concurrent call
    end if;
  end if;

  v_high := (org_setting(v_org, 'vision.confidence_high_threshold') #>> '{}')::numeric;

  for v_d in select * from jsonb_array_elements(p_detections)
  loop
    v_item := nullif(v_d->>'inventory_item_id','')::uuid;
    v_qty  := (v_d->>'quantity')::integer;
    v_conf := (v_d->>'confidence')::numeric;
    v_user_conf := coalesce((v_d->>'user_confirmed')::boolean, false);

    if v_conf >= v_high then
      if v_is_service then
        -- Service-safe writer; the camera event id links the change for idempotency.
        perform apply_inventory_change(
          v_org, v_item, v_qty, 'camera', p_camera_event,
          jsonb_build_object('kind','vision_high','ref_id', p_camera_event)::text, null
        );
      else
        perform apply_inventory_change_v2(
          v_item, v_qty, 'camera',
          jsonb_build_object('kind','vision_high','ref_id', p_camera_event)
        );
      end if;
    elsif v_user_conf then
      update camera_events set status='approved', reviewed_by = auth.uid(), reviewed_at = now()
       where id = p_camera_event;
      if v_is_service then
        perform apply_inventory_change(
          v_org, v_item, v_qty, 'camera', p_camera_event,
          jsonb_build_object('kind','vision_verified','ref_id', p_camera_event)::text, null
        );
      else
        perform apply_inventory_change_v2(
          v_item, v_qty, 'camera',
          jsonb_build_object('kind','vision_verified','ref_id', p_camera_event)
        );
      end if;
    else
      v_event_status := 'needs_review';
      v_pending := v_pending || jsonb_build_object(
        'inventory_item_id', v_d->>'inventory_item_id',
        'quantity', v_qty,
        'confidence', v_conf
      );
    end if;
  end loop;

  update camera_events
     set status = v_event_status,
         detections = case when v_event_status = 'needs_review' then v_pending else null end
   where id = p_camera_event;
end $$;

revoke execute on function accept_vision_detection(uuid, jsonb) from public, anon;
grant execute on function accept_vision_detection(uuid, jsonb) to authenticated, service_role;

notify pgrst, 'reload schema';
