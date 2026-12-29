-- =============================================================================
-- 0085 — drop dead legacy objects left behind by removed subsystems.
--
-- 1. check_ai_quota(uuid, text): the monthly AI-call gate the in-repo camera
--    worker (removed 2026-05-28) called before invoking Claude. Nothing in the
--    web app ever calls it (verified by full-tree grep), so it is dead.
--    DELIBERATELY KEPT: the ai_call_log table and organizations.ai_calls_monthly_cap
--    column it read — both still back the AI-usage display in the sidebar and
--    /settings/ai-usage, so they are NOT dropped here.
--
-- 2. migration_0025_skipped: a one-shot triage table (migration 0025) for
--    carry-forward identifier keys that failed to classify. Its own comment said
--    it would be "drained manually before 0032 ships"; we are at 0085 and it is
--    still present, never RLS-enabled, holding only global-catalog residue (no
--    organization_id). Drop it.
--
-- Both drops use IF EXISTS so they are idempotent and safe even if a prior
-- out-of-band apply already removed them (migration-drift safe).
-- =============================================================================

drop function if exists public.check_ai_quota(uuid, text);

drop table if exists public.migration_0025_skipped;
