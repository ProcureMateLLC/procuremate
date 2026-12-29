-- =============================================================================
-- Tighten EXECUTE grants on the SECURITY DEFINER RPC surface.
--
-- Previously these functions were callable by `anon` (and a few defaulted to
-- PUBLIC). The in-function guard added in 0008 already blocks cross-tenant
-- access, but revoking EXECUTE removes the public RPC endpoint entirely so
-- they don't even appear in `/rest/v1/rpc/...` for unauthenticated users.
--
-- Service role bypasses these grants (it's a superuser-equivalent role), so
-- the camera worker continues to call check_ai_quota and apply_inventory_change.
-- =============================================================================

-- apply_inventory_change: only authenticated users (donations form, etc.) +
-- service role (camera worker via /api/internal/ingest-event) call this.
revoke execute on function apply_inventory_change(
  uuid, uuid, integer, inventory_change_source_t, uuid, text, text, uuid
) from public, anon;
grant execute on function apply_inventory_change(
  uuid, uuid, integer, inventory_change_source_t, uuid, text, text, uuid
) to authenticated;

-- audit_log_write: same posture — authenticated app + service role.
revoke execute on function audit_log_write(
  uuid, uuid, text, audit_action_t, text, text, jsonb
) from public, anon;
-- (already granted to authenticated in 0008; re-assert for clarity.)
grant execute on function audit_log_write(
  uuid, uuid, text, audit_action_t, text, text, jsonb
) to authenticated;

-- restock_projection_for_org: dashboard reads it as the signed-in user.
revoke execute on function restock_projection_for_org(uuid, integer)
  from public, anon;
grant execute on function restock_projection_for_org(uuid, integer)
  to authenticated;

-- check_ai_quota: ONLY the camera worker (service role) needs to call this.
-- No authenticated user should be incrementing the org's AI counter directly.
revoke execute on function check_ai_quota(uuid, text)
  from public, anon, authenticated;

-- current_organization_id: invoked inside RLS policy expressions, which run
-- with the policy owner's privileges, so authenticated doesn't need direct
-- EXECUTE for RLS to work. Keep it granted to authenticated anyway since some
-- helper code may call it directly — but lock anon out.
revoke execute on function current_organization_id() from public, anon;
grant execute on function current_organization_id() to authenticated;
