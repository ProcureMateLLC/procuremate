-- =============================================================================
-- Foundation Spec v2 §1.3 + §5.8 — organizations fields the spec requires that
-- the schema is missing: slug, created_by, onboarding_status (state machine),
-- vendor_universe_status.
--
-- NOT added (per plan-gate decisions):
--   stripe_customer_id / stripe_subscription_id / billing_status — billing skipped.
--   optimization_mode column — already lives in org_settings('optimization.default_mode');
--     we keep the single source of truth there and seed it per-vertical at org creation.
--
-- State machine (§5.8):
--   account_created → org_inferred (pre-confirm, SESSION ONLY, never persisted) →
--   org_created → vendor_universe_seeded → first_inventory_added →
--   first_recommendation_shown → complete
-- =============================================================================

create type onboarding_status_t as enum (
  'account_created',
  'org_inferred',
  'org_created',
  'vendor_universe_seeded',
  'first_inventory_added',
  'first_recommendation_shown',
  'complete'
);

create type vendor_universe_status_t as enum (
  'pending',
  'researching',
  'reviewing',
  'complete'
);

alter table organizations
  add column slug text unique,
  add column created_by uuid references users(id) on delete set null,
  add column onboarding_status onboarding_status_t not null default 'org_created',
  add column vendor_universe_status vendor_universe_status_t not null default 'pending';

comment on column organizations.onboarding_status is
  'Foundation Spec v2 §5.8 onboarding state machine. Pre-confirmation state (org_inferred) lives in chat session state, never as a row — so a row existing already implies >= org_created.';
comment on column organizations.slug is
  'URL-safe org identifier. Unique. Backfilled from name; set at creation going forward.';

-- Back-compat: existing orgs that already finished onboarding are 'complete'.
update organizations set onboarding_status = 'complete' where onboarded_at is not null;

-- Existing orgs predate the vendor-universe research job; treat their universe as
-- complete so the dashboard does not show a "researching" spinner forever.
update organizations set vendor_universe_status = 'complete' where onboarded_at is not null;

-- Backfill slug: slugify(name) + short id suffix guarantees uniqueness.
update organizations
  set slug = regexp_replace(lower(coalesce(nullif(trim(name), ''), 'org')), '[^a-z0-9]+', '-', 'g')
             || '-' || substr(id::text, 1, 8)
  where slug is null;
