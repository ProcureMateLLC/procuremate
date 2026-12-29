-- WS14-T9: drop the two retired ways to approve a camera reading. Approved to
-- open as a PR on 2026-10-18 (plan DECISIONS.md section 5); merge only after
-- the team confirms WS14-D5. Merging applies this to production immediately.
--
-- 1. public.approve_high_confidence_events(uuid, numeric) (0016) powered the
--    "Approve all" button deleted in July. 20261003130000 revoked it from
--    authenticated and said dropping it was a later PR. This is that PR.
--
-- 2. public.approve_inference_result(uuid), the whole-result approval, is
--    SECURITY DEFINER and still granted to authenticated (20261011213141:89-115),
--    so any signed-in reviewer could approve a reading through PostgREST
--    without naming its items. No app code calls it: the web review route
--    (apps/web/app/api/inference-results/[id]/review/route.ts) deliberately
--    uses approve_inference_result_items, as do the handheld and lib/review.
--    It is a second approval path beside approve_inference_result_items.
--
-- No database function calls either one (checked across every migration), so
-- nothing late-bound breaks. camera_attribution.legacy_approve stays:
-- camera_attribution.try_apply's 'review' branch still calls it
-- (20260923173346:323-329), and redefining try_apply is out of scope.
--
-- Live safety: two DROP FUNCTION statements; no table, row or grant elsewhere
-- changes. The running web never calls either function. Reversal: recreate
-- approve_inference_result from 20261011213141:89-115 (with its revoke/grant),
-- and approve_high_confidence_events from 0016 with the revoke in
-- 20261003130000.
begin;
set local lock_timeout = '10s';

drop function if exists public.approve_high_confidence_events(uuid, numeric);
drop function if exists public.approve_inference_result(uuid);

notify pgrst, 'reload schema';
commit;
