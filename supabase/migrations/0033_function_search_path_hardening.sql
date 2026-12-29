-- 0033 — function search_path hardening + role_capabilities select policy
--
-- Supabase advisors flagged 7 helper functions as missing an explicit
-- search_path GUC. The Postgres default leaks the caller's session GUC
-- into security-definer code paths, so we pin each to `public` (the only
-- schema these helpers touch) via `alter function ... set search_path`.
-- This is non-destructive — the function body is untouched, only the
-- per-function GUC is attached.
--
-- Also, `role_capabilities` is RLS-enabled with no policies (deny-all
-- to authenticated). Capability rows describe what each role may do and
-- are public-readable across orgs; add an explicit `for select` policy
-- so authenticated users (UI capability gating) can read them, while
-- still blocking writes by omitting any insert/update/delete policy.
--
-- `migration_0025_skipped` stays RLS-enabled-no-policy on purpose — only
-- service-role triage reads it. A comment records the intent so future
-- advisor passes don't reopen it as a finding.

alter function public.org_setting(uuid, text) set search_path = public;
alter function public.price_is_stale(timestamptz, uuid) set search_path = public;
alter function public.tr_resolved_conflict_unfreezes() set search_path = public;
alter function public.tr_soft_remove_cancels_recs() set search_path = public;
alter function public.nil_uuid() set search_path = public;
alter function public.tr_open_conflict_freezes_urgency() set search_path = public;
alter function public.resolve_identifier(text, identifier_type_t) set search_path = public;

drop policy if exists role_capabilities_select on public.role_capabilities;
create policy role_capabilities_select on public.role_capabilities
  for select to authenticated using (true);

comment on table public.migration_0025_skipped is
  'Service-role-only triage table; RLS enabled with no policy is intentional to deny all authenticated access.';
