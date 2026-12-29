-- =============================================================================
-- 0036_users_rls_no_recursion — break the infinite-recursion in the
-- "owners manage users" RLS policy on public.users.
--
-- The prior policy referenced public.users from inside its own USING clause
-- (a subquery to check the caller's role), which Postgres re-evaluates under
-- RLS and recurses. Move that role check into a SECURITY DEFINER helper
-- (is_owner_or_manager) so the policy no longer self-references the table.
--
-- Applied directly to the remote project on 2026-05-24 (version 20260524140603)
-- and captured here so the repo remains the source of truth.
-- =============================================================================

create or replace function public.is_owner_or_manager()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.users
    where id = (select auth.uid())
      and role in ('owner'::user_role_t, 'manager'::user_role_t)
  );
$$;

revoke execute on function public.is_owner_or_manager() from public, anon;
grant execute on function public.is_owner_or_manager() to authenticated;

drop policy if exists "owners manage users" on public.users;

create policy "owners manage users"
  on public.users for all to authenticated
  using (
    organization_id = current_organization_id()
    and public.is_owner_or_manager()
  )
  with check (organization_id = current_organization_id());
