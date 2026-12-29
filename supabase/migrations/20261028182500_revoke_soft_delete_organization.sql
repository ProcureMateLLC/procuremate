-- Revoke soft_delete_organization() from every client role. Found by the
-- 2026-10-28 read-only Supabase audit.
--
-- The function is SECURITY DEFINER and was still executable by authenticated,
-- guarded only by is_owner_or_manager(). Any owner or manager could call
-- POST /rest/v1/rpc/soft_delete_organization and set organizations.deleted_at
-- on their own workspace. current_organization_id() then returns null for
-- every member, so every RLS policy and RPC refuses them, and nothing in the
-- app can undo it; only the service role can (devdash admin_set_org_deleted).
--
-- Nothing calls it: no web, mobile, Desktop or devdash code, no pgTAP test, and
-- no recorded production call. 20260708120000 already noted it is "Not wired to
-- any current UI". Revoking rather than dropping leaves database.types.ts
-- unchanged; the drop can ride with the other dead functions later.
--
-- Safe for the code already running, since no caller exists. Merging applies
-- this to production immediately.

revoke execute on function public.soft_delete_organization() from public, anon, authenticated;
