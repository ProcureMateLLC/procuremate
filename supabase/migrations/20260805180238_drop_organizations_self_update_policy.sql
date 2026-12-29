-- Close a self-serve billing bypass: remove the client's direct UPDATE path
-- onto `organizations`.
--
-- WHAT WAS WRONG
-- The policy "owners can update org" read:
--
--   for update using (id = current_organization_id() and is_owner_or_manager())
--
-- with no WITH CHECK. Two problems compound:
--
--   1. RLS cannot restrict COLUMNS. The predicate decides which ROWS are
--      writable, not which fields. `authenticated` holds a column-level UPDATE
--      grant on every column of `organizations`, including `included_locations`,
--      `billing_status`, `stripe_customer_id`, `plan`, and `deleted_at`.
--   2. No WITH CHECK means the resulting row is unconstrained, so the same
--      statement could rewrite `id` and move the row outside the predicate that
--      authorised the write in the first place.
--
-- Together those let any owner or manager PATCH their own org row straight
-- through PostgREST with nothing but their ordinary session and the public
-- anon key:
--
--   PATCH /rest/v1/organizations?id=eq.<their-own-org>
--   {"included_locations": 9999}
--
-- `included_locations` is the per-location billing allowance: lib/stripe/
-- location-addon.ts computes paidLocationQuantity(locationCount,
-- included_locations), so inflating it drives the billable add-on quantity to
-- zero. `billing_status` tampering is inert only because
-- BILLING_ENFORCEMENT_ENABLED currently defaults to 'false' — it becomes live
-- the moment enforcement is switched on.
--
-- WHY DROP RATHER THAN ADD `WITH CHECK`
-- Adding WITH CHECK would fix problem 2 and leave problem 1 completely intact —
-- the column grant is what actually does the damage, and no row predicate can
-- constrain it. The policy also turns out to be dead weight: nothing in the
-- product writes to `organizations` from a user-scoped client. Every tenant-
-- facing mutation already goes through a SECURITY DEFINER RPC that enforces its
-- own guards (set_org_setting, set_org_par_config, advance_onboarding_status,
-- soft_delete_organization), and the two server-side writers — the Stripe
-- webhook and the unsubscribe handler — use the service-role client, which is
-- not subject to RLS. Org INSERT already works this way: there has never been an
-- INSERT policy, because create_org_from_onboarding owns that path.
--
-- So this migration makes `organizations` RPC-only for writes, which is what the
-- application already assumed it was.
--
-- Reads are untouched: "orgs visible to members" still serves every surface.

drop policy if exists "owners can update org" on organizations;

-- Defence in depth. Dropping the policy alone is sufficient today — with no
-- UPDATE policy, RLS denies every `authenticated` write. But that guarantee
-- rests on the *absence* of a policy, which is exactly the kind of thing a
-- future migration adds back without realising the column grant is still open.
-- Revoking the privilege makes the closure explicit and survives a loose policy
-- being reintroduced.
--
-- service_role and postgres keep their grants, so the webhook, the unsubscribe
-- handler, the admin_* staff RPCs, and every SECURITY DEFINER function are
-- unaffected.
revoke update on organizations from authenticated, anon;

comment on table organizations is
  'Tenant root. Writes are RPC-only: `authenticated` has no UPDATE grant and no '
  'UPDATE policy by design (20260805180238). Mutate via a SECURITY DEFINER RPC '
  'or the service-role client, never a user-scoped PostgREST PATCH.';
