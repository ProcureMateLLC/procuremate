-- =============================================================================
-- Revoke EXECUTE on `public.rls_auto_enable()`.
--
-- This function is an EVENT TRIGGER that runs implicitly when a new table is
-- created — it's never meant to be called directly. Surfaced by the security
-- advisor as `0028_anon_security_definer_function_executable` because the
-- function was created without an explicit grant policy and inherited the
-- default (callable by anon via /rest/v1/rpc/rls_auto_enable).
--
-- The function lives in the live DB but isn't represented in any earlier
-- migration (configuration drift from the Supabase template). This migration
-- is purely a permissions fix; it doesn't recreate the function.
--
-- The DO/EXCEPTION block makes the migration safe on fresh databases (e.g.
-- Supabase auto-created PR preview branches) where the drift-installed
-- function doesn't exist. Without the guard the migration fails with
-- `undefined_function`, which blocks every subsequent migration from running
-- on preview branches.
-- =============================================================================

do $$
begin
  revoke execute on function public.rls_auto_enable() from public, anon, authenticated;
exception
  when undefined_function then null;
end $$;
