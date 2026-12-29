-- Close the last path that writes model-suggested camera changes to stock counts
-- with nobody reviewing them, and clear webcam review rows nothing can show.
--
-- 1. approve_high_confidence_events (0016) powered the "Approve all
--    high-confidence" button on the old /review page, which #485 deleted on
--    2026-07-28. Nothing in apps/, packages/ or agent/ calls it, yet it is still
--    SECURITY DEFINER and executable by every signed-in member. It applies each
--    needs_review camera event's ai_raw_response changes through
--    apply_inventory_change with no vision.accept check and no user_confirmed
--    proof, at a confidence floor the caller picks (0 is allowed). That bypasses
--    the write-safety contract every other camera path now follows
--    (20260731011234: a camera-sourced change needs a person's confirmation).
--    0016 already revoked PUBLIC and anon, so revoking authenticated here
--    actually removes the grant. The function stays in place; dropping it is a
--    later PR, per the forward-only two-step rule. Generated types are unchanged.
--
-- 2. Every review surface (web /inventory/review, the item modal, the phone
--    Review screen) builds a camera-event card only from camera_events.detections.
--    The browser-webcam route never filled that column, so its needs_review rows
--    can never be confirmed or dismissed from the product. They still inflate the
--    hub, Today, digest and push counts, and with no age limit they block moving
--    their camera and deleting its room (20260920140825). A row that still has
--    reviewable detections is left alone.

revoke execute on function public.approve_high_confidence_events(uuid, numeric)
  from public, anon, authenticated;

do $$
declare
  v_rejected integer;
begin
  update public.camera_events e
     set status = 'rejected',
         reviewed_at = now()
   where e.status = 'needs_review'
     and case
           when jsonb_typeof(e.detections) = 'array' then jsonb_array_length(e.detections)
           else 0
         end = 0;
  get diagnostics v_rejected = row_count;
  raise notice 'rejected % camera event(s) with nothing to review', v_rejected;
end;
$$;

notify pgrst, 'reload schema';
