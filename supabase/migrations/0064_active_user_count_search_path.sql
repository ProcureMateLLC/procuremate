-- =============================================================================
-- 0062_active_user_count_search_path
--
-- Harden active_user_count by setting an explicit search_path. Without it, the
-- function inherits the caller's path which a malicious caller could manipulate
-- (e.g., schema-shadowing the users table). Matches the pattern from 0033.
-- =============================================================================

create or replace function active_user_count(p_org uuid)
returns integer
language sql
stable
set search_path = public, pg_catalog
as $$
  select count(*)::int from users where organization_id = p_org and removed_at is null;
$$;
