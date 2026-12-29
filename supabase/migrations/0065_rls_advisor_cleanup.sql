-- =============================================================================
-- RLS advisor cleanup — clears Supabase database-linter warnings with no
-- behavior change.
--
-- 1. auth_rls_initplan (0003): three SELECT policies re-evaluated auth.uid()
--    per row. Wrap it in (select auth.uid()) so Postgres caches the value for
--    the statement (same pattern as migration 0018).
--      - audit_log "audit_log readable by owners"
--      - invitations "invitations_select_owner"
--      - subscriptions "subscriptions_read_own"
--
-- 2. multiple_permissive_policies (0006): several tables carried a redundant
--    `FOR ALL USING (false)` "no_direct_writes" policy alongside a real SELECT
--    policy. Because FOR ALL also covers SELECT, every read evaluated two
--    permissive policies. RLS already denies INSERT/UPDATE/DELETE by default
--    when no permissive write policy exists (these tables are written only via
--    SECURITY DEFINER RPCs / the service role, which bypass RLS), so dropping
--    the all-false policy is behavior-preserving and removes the duplicate.
--      - inventory_conflicts, invitations, item_identifiers, org_settings,
--        recommendations, reorder_threshold_proposals
--    For `users`, the management policy is FOR ALL with a real predicate, so it
--    is split into write-only (insert/update/delete) policies; reads continue
--    through "users see own org members".
--
-- 3. stripe_events: document that RLS-enabled-with-no-policy is intentional
--    (service-role-only), mirroring migration_0025_skipped.
-- =============================================================================

-- 1. auth_rls_initplan -------------------------------------------------------

drop policy if exists "audit_log readable by owners" on public.audit_log;
create policy "audit_log readable by owners" on public.audit_log
  for select to authenticated
  using (
    organization_id = current_organization_id()
    and exists (
      select 1 from public.users u
      where u.id = (select auth.uid()) and u.role = 'owner'::user_role_t
    )
  );

drop policy if exists "invitations_select_owner" on public.invitations;
create policy "invitations_select_owner" on public.invitations
  for select to authenticated
  using (
    organization_id = current_organization_id()
    and exists (
      select 1 from public.users u
      where u.id = (select auth.uid()) and u.role = 'owner'::user_role_t
    )
  );

drop policy if exists "subscriptions_read_own" on public.subscriptions;
create policy "subscriptions_read_own" on public.subscriptions
  for select
  using (
    organization_id = (select organization_id from public.users where id = (select auth.uid()))
  );

-- 2. multiple_permissive_policies --------------------------------------------

-- Tables where the all-false write guard is redundant with RLS default-deny.
-- Reads keep their dedicated *_select policy; writes stay denied by default.
drop policy if exists "inventory_conflicts_no_direct_writes" on public.inventory_conflicts;
drop policy if exists "invitations_no_direct_writes" on public.invitations;
drop policy if exists "item_identifiers_no_direct_writes" on public.item_identifiers;
drop policy if exists "org_settings_no_direct_writes" on public.org_settings;
drop policy if exists "recommendations_no_direct_writes" on public.recommendations;
drop policy if exists "reorder_proposals_no_direct_writes" on public.reorder_threshold_proposals;

-- users: split the FOR ALL management policy into write-only policies so it no
-- longer doubles as a second permissive SELECT. Predicates are unchanged from
-- the original "owners manage users" (insert checked org-only; update/delete
-- gated by is_owner_or_manager()); reads go through "users see own org members".
drop policy if exists "owners manage users" on public.users;

create policy "users_insert_by_owner_manager" on public.users
  for insert to authenticated
  with check (organization_id = current_organization_id());

create policy "users_update_by_owner_manager" on public.users
  for update to authenticated
  using (organization_id = current_organization_id() and is_owner_or_manager())
  with check (organization_id = current_organization_id());

create policy "users_delete_by_owner_manager" on public.users
  for delete to authenticated
  using (organization_id = current_organization_id() and is_owner_or_manager());

-- 3. document the intentional deny-all on stripe_events ----------------------

comment on table public.stripe_events is
  'Service-role-only Stripe webhook idempotency log; RLS enabled with no policy is intentional to deny all authenticated access.';
