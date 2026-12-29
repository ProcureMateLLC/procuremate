-- =============================================================================
-- 0060_drop_old_update_inventory_metadata
--
-- Migration 0059 added a 7-arg version of update_inventory_metadata (added
-- p_unit + p_primary_vendor) but did not drop the original 5-arg version,
-- so PostgreSQL now has two overloads and resolves callers like
-- `update_inventory_metadata(uuid, null, null, null, integer)` to neither —
-- the pgTAP tests fail with "function ... is not unique".
--
-- Drop the old signature; the 7-arg version's defaults cover every prior
-- callsite (RPC clients pass named params via Supabase's .rpc()).
-- =============================================================================

drop function if exists public.update_inventory_metadata(uuid, text, text, uuid, integer);
