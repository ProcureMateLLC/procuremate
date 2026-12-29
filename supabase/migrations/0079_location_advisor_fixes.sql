-- =============================================================================
-- Location System v2 — advisor fixes for 0077 (building tier) and 0078 (transfers).
--
-- 1. Cover the transfers foreign keys with indexes (Supabase performance linter
--    `unindexed_foreign_keys`; the repo indexes every FK — see 0038). The room and
--    org FKs were already indexed in 0078; these three were not.
-- 2. Close a tenant-isolation gap: ensure_unassigned_room(p_org) is an INTERNAL
--    helper (only ever called from other SECURITY DEFINER functions with
--    p_org = current_organization_id()), but it takes an arbitrary org id and has
--    no tenant guard — and the `authenticated` role could reach it over REST
--    (/rest/v1/rpc/ensure_unassigned_room) via Supabase's default execute grant,
--    letting a user seed a "Main building" / "Unassigned" room in another org.
--    Revoking EXECUTE from `authenticated` removes the REST exposure; the internal
--    SECURITY DEFINER callers run as the function owner and are unaffected.
-- =============================================================================

create index if not exists transfers_from_item_idx on transfers(from_item_id);
create index if not exists transfers_to_item_idx on transfers(to_item_id);
create index if not exists transfers_created_by_idx on transfers(created_by);

revoke all on function ensure_unassigned_room(uuid) from public, anon, authenticated;
