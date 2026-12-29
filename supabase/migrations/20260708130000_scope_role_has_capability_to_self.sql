-- Harden role_has_capability: a signed-in user may only query their OWN
-- capabilities.
--
-- Before: the function (SECURITY DEFINER, EXECUTE granted to authenticated)
-- accepted any p_user, so a signed-in user who knew another user's UUID could
-- probe a boolean — "does that user's role grant capability X" — a low-severity
-- cross-tenant role-tier disclosure surfaced by Supabase advisor 0029.
--
-- After: it only answers for the caller themselves. This is behaviour-preserving
-- for the app: role_has_capability is an internal guard helper and every one of
-- its ~60 call sites already passes auth.uid() ("can *I* do this"). A foreign
-- p_user now returns false instead of leaking. Still never returns NULL
-- (migration 0035's contract is preserved).
create or replace function public.role_has_capability(p_user uuid, p_cap text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(
    (select coalesce(rc.granted, false)
       from users u
       join role_capabilities rc on rc.role = u.role
      where u.id = p_user
        and p_user = (select auth.uid())
        and rc.capability = p_cap
      limit 1),
    false
  )
$$;
