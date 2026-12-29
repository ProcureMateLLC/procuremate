-- Back the app-layer self-lockout guard with RLS so it can't be bypassed.
--
-- app/api/team PATCH blocks an admin from dropping their own role to staff, but
-- the underlying write is a raw `update users set role = …` governed by the
-- `users_update_by_owner_manager` policy (migration 0110), whose WITH CHECK did
-- not constrain the new role. Since the authenticated Supabase client is exposed
-- to the browser, a sole admin could call PostgREST directly and demote
-- themselves to staff — leaving the org with zero administrators and no recovery
-- UI (no one can manage team/billing).
--
-- Add `NOT (id = auth.uid() AND role = 'staff')` to the policy's WITH CHECK: an
-- admin can still change anyone else's role and can still move their own role
-- between owner/manager (equal power), but can never set their OWN row to staff.
-- Combined with `remove_member` already blocking self-removal, at least one admin
-- always remains. USING is left unchanged.
alter policy "users_update_by_owner_manager" on public.users
  with check (
    organization_id = current_organization_id()
    and removed_at is null
    and not (id = (select auth.uid()) and role = 'staff'::user_role_t)
  );
