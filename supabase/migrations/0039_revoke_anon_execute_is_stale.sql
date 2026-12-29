-- =============================================================================
-- 0039_revoke_anon_execute_is_stale — completes 0037. The is_stale(recommendations)
-- computed helper (SECURITY INVOKER, used as a PostgREST computed column) still
-- carried the default PUBLIC execute grant. Lock it to authenticated for
-- consistency with the rest of the RPC surface. Low risk (pure function, no
-- table access of its own), but leaves zero functions reachable by `anon`.
-- =============================================================================

-- is_stale(recommendations) is created in 0044. Guard against fresh-DB runs
-- where the function doesn't exist yet; 0044 handles the grant/revoke there.
do $$ begin
  revoke execute on function public.is_stale(public.recommendations) from anon, public;
  grant  execute on function public.is_stale(public.recommendations) to authenticated;
exception when undefined_function then null;
end $$;
