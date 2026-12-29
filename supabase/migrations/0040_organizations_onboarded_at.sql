-- =============================================================================
-- 0040_organizations_onboarded_at
--
-- The /buy tab distinguishes a brand-new org (show the onboarding CTA) from an
-- onboarded org whose vendor research hasn't produced vendors yet (show
-- "research in progress") via organizations.onboarded_at — see the buy-tab
-- design spec and
-- getOnboardingState() in lib/recommendations/reads.ts.
--
-- The column was specified but never added in a migration, so the read failed
-- with `column organizations.onboarded_at does not exist` and crashed /buy.
-- Add it (nullable: null = not yet onboarded, the correct default for every
-- existing org). Nothing writes it yet, so orgs stay in the onboarding-CTA
-- state until onboarding-completion wiring lands.
-- =============================================================================

alter table organizations
  add column if not exists onboarded_at timestamptz;

comment on column organizations.onboarded_at is
  'Timestamp the org completed onboarding. Null = not yet onboarded (drives the '
  '/buy empty-state choice). Set when the onboarding flow is wired to mark completion.';
