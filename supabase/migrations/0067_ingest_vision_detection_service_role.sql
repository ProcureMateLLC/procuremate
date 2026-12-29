-- supabase/migrations/0067_ingest_vision_detection_service_role.sql
--
-- Make accept_vision_detection callable by the Roboflow ingest webhook.
--
-- /api/internal/ingest-event posts detections using the SERVICE-ROLE client
-- (it's authenticated by an HMAC shared secret, not a logged-in user). The
-- previous definition only worked for a human reviewer: it derived the org from
-- current_organization_id() and gated on role_has_capability(auth.uid(), ...).
-- Under the service-role key auth.uid() is NULL, so current_organization_id()
-- returns NULL and the capability check returns false -> every ingest POST
-- raised 'forbidden: capability' and recorded nothing.
--
-- This adds a dedicated service-role branch:
--   * org is taken from the camera_events row (no auth.uid() to resolve it),
--   * the human capability gate is skipped (the HMAC + service-role key is the
--     trust boundary for machine ingest),
--   * inventory is written through the lower-level apply_inventory_change(),
--     which is service-role-safe (it skips its org guard when auth.uid() is
--     null and performs no capability check) — instead of apply_inventory_change_v2,
--     which is human-gated and is left untouched,
--   * an idempotency guard makes at-least-once webhook redelivery safe: if any
--     inventory_change already references this camera event, the call no-ops
--     instead of double-applying the deltas.
--
-- The authenticated review-UI path (camera-events/[id]/review) is byte-for-byte
-- unchanged: same org resolution, same capability gate, same apply_inventory_change_v2
-- calls. Source: 0052.

create or replace function accept_vision_detection(p_camera_event uuid, p_detections jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_is_service boolean := auth.role() = 'service_role';
  v_org uuid;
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
    -- Machine ingest (Roboflow). No auth.uid(): take org from the event row.
    select organization_id into v_org from camera_events where id = p_camera_event;
    if v_org is null then
      raise exception 'not found: camera event';
    end if;
    -- Idempotency: a redelivered ingest must not re-apply inventory. If any
    -- change already references this event, treat the call as already done.
    if exists (select 1 from inventory_changes where camera_event_id = p_camera_event) then
      return;
    end if;
  else
    v_org := current_organization_id();
    if role_has_capability(auth.uid(), 'vision.accept') is not true then
      raise exception 'forbidden: capability';
    end if;
    if not exists (select 1 from camera_events where id = p_camera_event and organization_id = v_org) then
      raise exception 'forbidden: event not in org';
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

grant execute on function accept_vision_detection(uuid, jsonb) to authenticated, service_role;
