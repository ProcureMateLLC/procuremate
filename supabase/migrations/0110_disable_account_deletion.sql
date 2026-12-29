-- 0110_disable_account_deletion.sql
--
-- Product decision: user accounts are NEVER deleted, for anyone. Close every
-- account-removal path on public.users:
--   1. Drop the soft-remove RPC `remove_member` (its only caller, /api/team PATCH,
--      no longer invokes it).
--   2. Drop the direct hard-DELETE RLS policy — an owner/manager could otherwise
--      `DELETE` a users row straight through PostgREST, bypassing the RPC.
--   3. Tighten the owner/manager UPDATE policy: it still allows legitimate changes
--      (e.g. role) but can NEVER set `removed_at` — closing the raw
--      soft-delete-via-UPDATE bypass. `removed_at` was only ever set by the
--      (now-dropped) RPC, so active-member role changes (removed_at stays null) are
--      unaffected.
--
-- Org soft-delete (`soft_delete_organization`) is a separate, intentional action
-- and is left untouched.

drop function if exists remove_member(uuid);

drop policy if exists "users_delete_by_owner_manager" on public.users;

drop policy if exists "users_update_by_owner_manager" on public.users;
create policy "users_update_by_owner_manager" on public.users
  for update to authenticated
  using (
    organization_id = current_organization_id()
    and is_owner_or_manager()
    and removed_at is null
  )
  with check (
    organization_id = current_organization_id()
    and removed_at is null
  );
