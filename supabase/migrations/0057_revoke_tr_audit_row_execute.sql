-- =============================================================================
-- 0057_revoke_tr_audit_row_execute
--
-- tr_audit_row() is a trigger-only function (attached via the 0047 do-block
-- to all customer-data tables). It was inadvertently callable as an RPC by
-- anon and authenticated since SECURITY DEFINER functions default to public
-- EXECUTE. Triggers bypass GRANT checks, so revoking does not affect the
-- normal write path.
-- =============================================================================

revoke execute on function public.tr_audit_row() from public, anon, authenticated;
