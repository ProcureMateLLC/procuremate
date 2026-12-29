-- Manager == Owner: grant managers the same admin powers as owners.
--
-- Product decision: an owner is just the account creator; a manager should be
-- able to do everything an owner can (invite/remove teammates, change roles,
-- read the audit log & pending invites, edit org settings, manage billing). The
-- only permission boundary that remains is staff (view-only) vs. admin
-- (owner/manager). The app layer gates on `canAdminister(role) = role !== 'staff'`;
-- this migration moves the DB layer (SECURITY DEFINER RPCs + RLS policies) onto
-- the existing `is_owner_or_manager()` helper so the two layers agree.
--
-- No table/column/enum changes → database.types.ts is unaffected.

begin;

-- Harden the shared admin predicate: a soft-removed member (removed_at set) must
-- never count as an admin, even though their role column still reads owner/manager.
-- Every caller (the RPCs below + users_update_by_owner_manager policy) benefits.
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
      and removed_at is null
      and role in ('owner'::user_role_t, 'manager'::user_role_t)
  );
$$;

-- create_invitation: any admin can invite (was owner-only).
create or replace function public.create_invitation(p_email text, p_role user_role_t default 'staff'::user_role_t)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org   uuid := current_organization_id();
  v_email text := lower(trim(p_email));
  v_token uuid;
begin
  if v_org is null then
    raise exception 'forbidden: no active organization';
  end if;
  if not is_owner_or_manager() then
    raise exception 'forbidden: admin access required to invite';
  end if;
  if p_role not in ('manager', 'staff') then
    raise exception 'invalid: role must be manager or staff';
  end if;
  if v_email = '' then
    raise exception 'invalid: email required';
  end if;
  if exists (select 1 from users where organization_id = v_org and lower(email) = v_email) then
    raise exception 'already a member of this organization';
  end if;

  update invitations
     set status = 'revoked'
   where organization_id = v_org and lower(email) = v_email and status = 'pending';

  insert into invitations (email, organization_id, role, inviter_user_id)
  values (v_email, v_org, p_role, auth.uid())
  returning token into v_token;

  return v_token;
end $$;

-- remove_member: any admin can soft-remove a member (was owner-only). Still
-- can't remove yourself (prevents self-lockout / an org with zero admins).
create or replace function public.remove_member(p_user uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org uuid := current_organization_id();
begin
  if v_org is null or not is_owner_or_manager() then
    raise exception 'forbidden: admin access required to remove members';
  end if;
  if p_user = auth.uid() then
    raise exception 'cannot remove yourself';
  end if;
  update users
     set removed_at = now(), removed_by = auth.uid()
   where id = p_user and organization_id = v_org and removed_at is null;
end $$;

-- revoke_invitation: any admin can revoke a pending invite (was owner-only).
create or replace function public.revoke_invitation(p_token uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org uuid := current_organization_id();
begin
  if not is_owner_or_manager() then
    raise exception 'forbidden: admin access required to revoke invites';
  end if;
  update invitations
     set status = 'revoked'
   where token = p_token and organization_id = v_org and status = 'pending';
end $$;

-- soft_delete_organization: parity with owner (was owner-only). Not wired to any
-- current UI, but kept consistent so the model has no owner-only carve-outs.
create or replace function public.soft_delete_organization()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org uuid := current_organization_id();
begin
  if v_org is null or not is_owner_or_manager() then
    raise exception 'forbidden: admin access required to delete the organization';
  end if;
  update organizations set deleted_at = now(), deleted_by = auth.uid()
   where id = v_org and deleted_at is null;
end $$;

-- RLS reads/writes that were owner-only now admit managers too.
alter policy "audit_log readable by owners" on public.audit_log
  using (organization_id = current_organization_id() and is_owner_or_manager());

alter policy "invitations_select_owner" on public.invitations
  using (organization_id = current_organization_id() and is_owner_or_manager());

alter policy "owners can update org" on public.organizations
  using (id = current_organization_id() and is_owner_or_manager());

commit;
