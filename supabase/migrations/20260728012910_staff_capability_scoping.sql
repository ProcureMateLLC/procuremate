-- =============================================================================
-- Staff capability scoping — the data-only UPDATE 0029 said would come.
--
-- 0029_role_capabilities seeded EVERY capability for every role, and its own
-- header called that out: "MVP seed: all three roles have all capabilities.
-- Q1 lands as a data-only UPDATE." No migration since has revoked any, so the
-- capability gate — which is correctly implemented in both the API layer
-- (getGrantedCapabilities filters granted = true) and in the SECURITY DEFINER
-- RPCs (role_has_capability) — has been inert: a staff user could accept vendor
-- switches, manage the vendor universe, and change org settings.
--
-- Staff keep day-to-day inventory work (create / adjust / soft_remove /
-- invoice.confirm / vision.accept / conflict.resolve / chat.memory) and lose
-- purchasing and administrative authority.
--
-- Revoked here:
--   recommendation.act  — accept / dismiss / snooze a vendor-switch rec. A
--                         purchasing decision, not a floor task.
--   vendor.manage       — add / remove vendors from the org's vendor universe.
--   settings.write      — org-level settings (e.g. the default optimization
--                         mode, reorder thresholds).
--
-- recommendation.research is NOT listed: it is already denied to staff by the
-- role rule in lib/auth/research-access.ts (canRunResearch), which
-- getChatCapabilities reconciles over this table.
--
-- UPDATE rather than DELETE: role_has_capability does
-- `coalesce(rc.granted, false)` and getGrantedCapabilities filters
-- `.eq('granted', true)`, so both layers honour the flag, and keeping the row
-- preserves the audit trail of what was deliberately turned off.
--
-- Blast radius (all verified before writing this): the three capabilities are
-- enforced in Postgres, so revoking them changes several surfaces beyond Argus:
-- the Buy board decision bar (/api/recommendations/[id]/accept|dismiss),
-- /api/org-settings, /api/vendors, and the reorder-threshold modal. Each
-- returns 403 once revoked.
--
-- Only the Buy board decision bar is gated in the UI so far. Settings
-- (vendors pane, optimization mode, AI thresholds) and the reorder-proposal
-- modal still RENDER their controls for staff, so those buttons now fail on
-- click. That is tracked as follow-up; do not read this migration as implying
-- the UI is fully gated.
--
-- Idempotent and reversible (set granted = true to restore).
-- =============================================================================

update public.role_capabilities
   set granted = false
 where role = 'staff'
   and capability in ('recommendation.act', 'vendor.manage', 'settings.write');

-- Belt and braces: if a future seed re-inserts these rows for staff, they land
-- denied rather than silently re-granting purchasing authority.
insert into public.role_capabilities (role, capability, granted) values
  ('staff', 'recommendation.act', false),
  ('staff', 'vendor.manage',      false),
  ('staff', 'settings.write',     false)
on conflict (role, capability) do update set granted = false;
