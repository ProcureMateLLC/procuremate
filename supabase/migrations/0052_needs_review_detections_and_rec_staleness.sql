-- =============================================================================
-- 0036_needs_review_detections_and_rec_staleness
--
-- Two schema gaps the frontend was already written/tested against but no
-- migration ever delivered:
--
--   1. camera_events.detections — the inventory "Needs review" flow reads the
--      below-threshold detections off the event row (getPendingDetectionsForOrg),
--      but the column never existed and accept_vision_detection never persisted
--      them. Add the column and have the RPC store the pending detections when
--      an event drops to 'needs_review'.
--
--   2. recommendations.is_stale — lib/recommendations/reads.ts tried to embed a
--      scalar function (`is_stale:price_is_stale(...)`) in a PostgREST select,
--      which PostgREST resolves as a (non-existent) foreign relationship. Expose
--      staleness as a PostgREST computed field instead, keeping the single
--      source of truth in price_is_stale() per 0028's design note.
-- =============================================================================

-- ----- 1. camera_events.detections -----------------------------------------

alter table camera_events
  add column if not exists detections jsonb;

comment on column camera_events.detections is
  'Below-threshold vision detections awaiting human review. Populated by '
  'accept_vision_detection when the event status becomes needs_review; null otherwise.';

-- Recreate accept_vision_detection (source: 0035) to persist the pending,
-- below-threshold detections onto the event row so the review UI can show them.
create or replace function accept_vision_detection(p_camera_event uuid, p_detections jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := current_organization_id();
  v_high numeric;
  v_event_status camera_event_status_t := 'approved';
  v_d jsonb;
  v_item uuid;
  v_qty integer;
  v_conf numeric;
  v_user_conf boolean;
  v_pending jsonb := '[]'::jsonb;
begin
  if role_has_capability(auth.uid(), 'vision.accept') is not true then
    raise exception 'forbidden: capability';
  end if;
  if not exists (select 1 from camera_events where id = p_camera_event and organization_id = v_org) then
    raise exception 'forbidden: event not in org';
  end if;
  v_high := (org_setting(v_org, 'vision.confidence_high_threshold') #>> '{}')::numeric;

  for v_d in select * from jsonb_array_elements(p_detections)
  loop
    v_item := nullif(v_d->>'inventory_item_id','')::uuid;
    v_qty  := (v_d->>'quantity')::integer;
    v_conf := (v_d->>'confidence')::numeric;
    v_user_conf := coalesce((v_d->>'user_confirmed')::boolean, false);

    if v_conf >= v_high then
      perform apply_inventory_change_v2(
        v_item, v_qty, 'camera',
        jsonb_build_object('kind','vision_high','ref_id', p_camera_event)
      );
    elsif v_user_conf then
      update camera_events set status='approved', reviewed_by = auth.uid(), reviewed_at = now()
       where id = p_camera_event;
      perform apply_inventory_change_v2(
        v_item, v_qty, 'camera',
        jsonb_build_object('kind','vision_verified','ref_id', p_camera_event)
      );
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
grant execute on function accept_vision_detection(uuid, jsonb) to authenticated;

-- ----- 2. recommendations.is_stale computed field --------------------------

-- price_is_stale (0030) is a two-arg scalar function, so it can't be embedded
-- as a PostgREST relationship. Wrap it in a single-table-arg computed field,
-- which PostgREST exposes as a virtual `is_stale` column on recommendations.
create or replace function public.is_stale(rec public.recommendations)
returns boolean language sql stable set search_path = public as $$
  select public.price_is_stale(rec.last_verified_at, rec.organization_id)
$$;

revoke execute on function public.is_stale(public.recommendations) from anon, public;
grant execute on function public.price_is_stale(timestamptz, uuid) to authenticated;
grant execute on function public.is_stale(public.recommendations) to authenticated;

-- Refresh PostgREST's schema cache so the new column + computed field are
-- visible immediately.
notify pgrst, 'reload schema';
