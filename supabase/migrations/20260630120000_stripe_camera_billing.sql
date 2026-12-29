-- Billing schema: drop the old per-location + per-seat subscription counters.
--
-- The shipped billing model is a FLAT $200/mo platform fee (a single Stripe line
-- item, qty 1) — no per-location, per-seat, or per-camera charges. (An earlier
-- draft billed $150 base + $80/connected-camera; that was dropped before launch,
-- so camera_count below is dormant.)
--
-- organizations billing columns (billing_status, trial_started_at, trial_ends_at,
-- stripe_customer_id) are unchanged and reused. Stripe's 'paused' status maps to
-- our existing 'locked' billing_status in application code (no enum change needed).

alter table public.subscriptions
  drop column if exists location_count,
  drop column if exists seat_count,
  add column if not exists camera_count integer not null default 0;

comment on column public.subscriptions.camera_count is
  'Reserved/dormant under the flat $200/mo platform plan — not billed or written by the app. Retained (default 0) so a future per-camera phase needs no schema change.';
