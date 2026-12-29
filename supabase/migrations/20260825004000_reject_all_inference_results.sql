-- ---------------------------------------------------------------------------
-- reject_all_inference_results — set-based companion to reject_inference_result
-- (20260722123100), for the Camera review "Dismiss all" control (PM-456).
--
-- The queue reached 743 pending rows in a day; clearing it one RPC call per row
-- would mean hundreds of round trips inside a single request. This does it as
-- one UPDATE. Same authority as the per-row path: `vision.accept` capability,
-- caller's own organization, only rows still awaiting review. Rows reviewed
-- concurrently in another tab simply fall out of the WHERE clause — a lost race
-- here is a row somebody handled, not a conflict worth raising.
--
-- p_camera scopes the sweep to one camera (dismiss-all-from-this-camera). A
-- camera id from another org matches nothing because the organization predicate
-- is ANDed, so there is no cross-tenant reach.
--
-- Deliberately clears every `needs_review` row, including legacy routine-check
-- rows the queue no longer surfaces (see shouldSurfaceInferenceReview) — those
-- are not decisions either, and leaving them behind would keep dead rows
-- pinned in the backlog read forever.
-- ---------------------------------------------------------------------------
create or replace function public.reject_all_inference_results(p_camera uuid default null)
returns integer
language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := current_organization_id();
  v_count integer;
begin
  if role_has_capability(auth.uid(), 'vision.accept') is not true then
    raise exception 'forbidden: capability';
  end if;
  if v_org is null then
    raise exception 'forbidden: no organization context';
  end if;
  update inference_results
     set status = 'rejected', pending_deltas = null,
         reviewed_by = auth.uid(), reviewed_at = now()
   where organization_id = v_org
     and status = 'needs_review'
     and (p_camera is null or camera_id = p_camera);
  get diagnostics v_count = row_count;
  return v_count;
end $$;

revoke execute on function public.reject_all_inference_results(uuid) from public, anon;
grant execute on function public.reject_all_inference_results(uuid) to authenticated;

notify pgrst, 'reload schema';
