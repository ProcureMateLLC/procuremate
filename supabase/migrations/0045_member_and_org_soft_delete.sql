-- =============================================================================
-- Foundation Spec v2 §6.4/§6.5 (member removal) + Q-MT-2 (org deletion).
--
-- §6.5: removing a member must PRESERVE their attribution (inventory_changes.created_by,
-- camera_events.reviewed_by, etc). The old /api/team hard-DELETEd the users row, which
-- nulled or orphaned all that attribution. We soft-delete instead: the row stays, only
-- the org relationship is severed.
--
-- §6.4 (immediate revocation, stronger than spec): rather than a brittle admin
-- token-rotation call, current_organization_id() now excludes removed members and
-- soft-deleted orgs. A removed member's org context becomes NULL on their VERY NEXT
-- request — every org-scoped RLS policy fails and session loading sends them to /setup.
-- No waiting for token refresh, no force-rotate button needed.
--
-- Q-MT-2 (rec): org deletion = soft-delete (deleted_at) + a 90-day purge function a
-- scheduled job calls. Soft-delete preserves audit/billing reconciliation; the purge
-- satisfies right-to-be-forgotten after the window.
-- =============================================================================

alter table users
  add column removed_at timestamptz,
  add column removed_by uuid references users(id) on delete set null;
create index users_active_idx on users(organization_id) where removed_at is null;

alter table organizations
  add column deleted_at timestamptz,
  add column deleted_by uuid references users(id) on delete set null;

-- Core tenant-resolution helper now ignores removed members and deleted orgs.
-- SECURITY DEFINER so it bypasses RLS on users/organizations (no recursion).
create or replace function current_organization_id()
returns uuid
language sql stable security definer set search_path = public as $$
  select u.organization_id
    from users u
    join organizations o on o.id = u.organization_id
   where u.id = auth.uid()
     and u.removed_at is null
     and o.deleted_at is null
$$;

-- Owner-only soft-remove of a teammate. Preserves the row (attribution intact);
-- severs access immediately via current_organization_id() above.
create or replace function remove_member(p_user uuid)
returns void
language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := current_organization_id();
begin
  if v_org is null or not exists (select 1 from users where id = auth.uid() and role = 'owner') then
    raise exception 'forbidden: only owners can remove members';
  end if;
  if p_user = auth.uid() then
    raise exception 'cannot remove yourself';
  end if;
  update users
     set removed_at = now(), removed_by = auth.uid()
   where id = p_user and organization_id = v_org and removed_at is null;
end $$;

-- Owner-only soft-delete of the caller's organization.
create or replace function soft_delete_organization()
returns void
language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := current_organization_id();
begin
  if v_org is null or not exists (select 1 from users where id = auth.uid() and role = 'owner') then
    raise exception 'forbidden: only owners can delete the organization';
  end if;
  update organizations set deleted_at = now(), deleted_by = auth.uid()
   where id = v_org and deleted_at is null;
end $$;

-- Q-MT-2 90-day purge. Service-role only (a scheduled job / cron calls it).
-- Hard-deletes orgs soft-deleted more than 90 days ago; FK cascades wipe tenant data.
create or replace function purge_deleted_organizations()
returns integer
language plpgsql security definer set search_path = public as $$
declare
  n integer;
begin
  if auth.role() <> 'service_role' then
    raise exception 'forbidden: service-role required';
  end if;
  with del as (
    delete from organizations
     where deleted_at is not null and deleted_at < now() - interval '90 days'
    returning id
  )
  select count(*) into n from del;
  return n;
end $$;

revoke all on function remove_member(uuid) from public, anon;
revoke all on function soft_delete_organization() from public, anon;
revoke all on function purge_deleted_organizations() from public, anon, authenticated;
grant execute on function remove_member(uuid) to authenticated;
grant execute on function soft_delete_organization() to authenticated;
