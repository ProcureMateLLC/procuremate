-- APPLIED TO PRODUCTION 2026-07-30 via MCP apply_migration.
-- The filename version matches supabase_migrations.schema_migrations exactly
-- (the MCP path stamps its own timestamp, so the file was renamed to match).
-- The DDL is CREATE OR REPLACE, so a replay is a no-op.

-- Unify the write-safety contract across BOTH vision ingestion paths.
--
-- 0106 established the rule for the camera-agent path: a delta auto-applies
-- only when a human corroborated it (`user_confirmed`), because a VLM's
-- self-reported confidence is not a calibrated probability and a hallucinated-
-- but-confident detection clears the same threshold as a real one.
--
-- accept_vision_detection — the webcam path — never got that treatment. It kept
-- a branch that wrote inventory on confidence alone:
--
--     if v_conf >= v_high then
--       perform apply_inventory_change(...)      -- no human in the loop
--
-- That branch was LIVE, not theoretical: `vision.confidence_high_threshold` is
-- set on every production org. It was safe only for a reason nothing in the
-- schema stated — the RPC has exactly one caller, the human review route, using
-- the cookie-bound RLS client, so a person had already approved by the time it
-- ran. Add one service-role caller and high-confidence detections would write
-- straight to authoritative counts with nobody looking.
-- apps/web/tests/unit/infra/vision-review-gate.test.ts exists purely to make
-- that unstated precondition fail loudly.
--
-- This removes the divergence at the source: the write now requires
-- `user_confirmed`, exactly like apply_inference_result. The guard test stays —
-- it is still worth failing loudly on a service-role caller — but it is no
-- longer the only thing standing between a machine and the stock count.
--
-- NOT behaviour-preserving, and an earlier draft of this comment wrongly said it
-- was. In the definition being replaced (20260722123100:416-427) the branch
-- order was `if v_conf >= v_high ... elsif v_user_conf`, so the CONFIDENCE
-- branch was evaluated FIRST. Since vision.confidence_high_threshold is 0.85 on
-- every production org and the review modal forwards the model's raw confidence
-- verbatim, every approval of a >=0.85 detection took that branch. It was the
-- live path, not an unreachable shortcut.
--
-- What actually changes, for approvals only (a reviewer was always present —
-- accept_vision_detection has a single caller, the human review route, and the
-- modal always sends user_confirmed: true, so no write is gained or lost):
--   * the inventory_changes proof kind becomes 'vision_verified' instead of
--     'vision_high', which relabels the history entry (lib/inventory/change-note.ts),
--   * camera_events.reviewed_by / reviewed_at are now stamped, where the
--     confidence branch recorded no reviewer at all.
--
-- Note the two branches were NOT equivalent: the confidence branch tagged its
-- change `vision_high` and left the event status to the loop default, while the
-- confirmed branch tags `vision_verified` and stamps reviewed_by/reviewed_at.
-- Collapsing onto the confirmed branch means approvals are now consistently
-- attributed to the reviewer — previously a high-confidence line was applied
-- with no reviewer recorded.
--
-- Everything else (service/human org resolution, row locks from
-- 20260722123100, per-branch idempotency, pending_deltas accumulation) is
-- preserved verbatim.

create or replace function accept_vision_detection(p_camera_event uuid, p_detections jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_is_service boolean := auth.role() = 'service_role';
  v_org uuid;
  v_status_existing camera_event_status_t;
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


  for v_d in select * from jsonb_array_elements(p_detections)
  loop
    v_item := nullif(v_d->>'inventory_item_id','')::uuid;
    v_qty  := (v_d->>'quantity')::integer;
    v_conf := (v_d->>'confidence')::numeric;
    v_user_conf := coalesce((v_d->>'user_confirmed')::boolean, false);

    -- Write-safety contract, unified with apply_inference_result (0106): a
    -- delta is applied ONLY when a human confirmed it. The confidence-gated
    -- writer that used to sit here is gone; model confidence, however high,
    -- no longer authorizes a write on this path either.
    if v_user_conf then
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
