-- 0108_room_qr_revoke_anon_execute.sql
--
-- Security hardening (advisor: anon_security_definer_function_executable).
-- 0105_room_qr_codes granted these three SECURITY DEFINER token-management
-- functions to `authenticated` but never revoked the default PUBLIC grant, so
-- the `anon` role could also call them via /rest/v1/rpc/*. The function bodies
-- already reject anon (current_organization_id() is null → 'forbidden: no
-- organization context'), so this is NOT currently exploitable — but it's a
-- defense-in-depth gap and the sibling room-QR functions (room_qr_add_item /
-- room_qr_new_token) already revoke from public/anon. Bring these in line.
--
-- DRAFT — applied + tested on a Supabase dev branch, not yet on production.

revoke all on function ensure_room_qr_token(uuid) from public, anon;
revoke all on function regenerate_room_qr_token(uuid) from public, anon;
revoke all on function set_room_qr_enabled(uuid, boolean) from public, anon;

-- (The authenticated grants from 0105 remain in place — admins still manage QR
-- tokens; only the redundant anon/public execute path is removed.)
