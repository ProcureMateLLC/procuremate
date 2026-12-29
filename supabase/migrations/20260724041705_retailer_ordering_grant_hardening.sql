-- =============================================================================
-- Corrects the EXECUTE grants on the retailer-ordering RPCs.
--
-- 20260724041559 used `revoke execute ... from authenticated`, which is a no-op:
-- Postgres grants EXECUTE to PUBLIC by default, and revoking from one role does
-- not remove the PUBLIC grant. The two service-role-only functions were
-- therefore still callable by `authenticated` (they refuse in-body on
-- auth.role(), so this was never exploitable — but the revoke read as a control
-- it was not providing).
--
-- 20260724041559 has since been corrected in place, so on a fresh database this
-- migration is an idempotent re-assertion of the same end state. It is kept as
-- its own file because it was applied separately to production and must stay in
-- step with supabase_migrations.schema_migrations.
-- =============================================================================

revoke execute on function retailer_connection_upsert(text, text, text, text) from public, anon;
revoke execute on function retailer_connection_delete(uuid) from public, anon;
revoke execute on function rec_lifecycle_mark_ordered(uuid, integer) from public, anon;
revoke execute on function rec_lifecycle_revert_ordered(uuid, uuid) from public, anon, authenticated;
revoke execute on function rec_lifecycle_mark_in_transit(uuid, uuid) from public, anon, authenticated;

grant execute on function retailer_connection_upsert(text, text, text, text) to authenticated;
grant execute on function retailer_connection_delete(uuid) to authenticated;
grant execute on function rec_lifecycle_mark_ordered(uuid, integer) to authenticated;

-- The two service-role-only functions already hold EXECUTE for service_role via
-- Postgres' default privileges, but make it explicit to match every other
-- service-role RPC in the repo and remove any ambiguity on a money path.
grant execute on function rec_lifecycle_revert_ordered(uuid, uuid) to service_role;
grant execute on function rec_lifecycle_mark_in_transit(uuid, uuid) to service_role;
