-- =============================================================================
-- Foundation Spec v2 §6 — teammate invitations (single-org model).
--
-- A real invitations table replaces the previous native-Supabase-invite +
-- eager users-row pre-binding. Token-based accept (§4.4), 7-day expiry
-- (Q-MT-3 rec B), single-use, owner-gated creation (§3.3).
--
-- Single-org note: accepting an invite sets the accepting user's ONE org to the
-- inviting org. There is no memberships table (multi-org deferred), so "join"
-- means "this becomes your org."
-- =============================================================================

create type invitation_status_t as enum ('pending', 'accepted', 'revoked', 'expired');

create table invitations (
  id               uuid primary key default uuid_generate_v4(),
  token            uuid not null unique default uuid_generate_v4(),
  email            text not null,
  organization_id  uuid not null references organizations(id) on delete cascade,
  role             user_role_t not null default 'owner',
  inviter_user_id  uuid references users(id) on delete set null,
  status           invitation_status_t not null default 'pending',
  expires_at       timestamptz not null default now() + interval '7 days',
  created_at       timestamptz not null default now(),
  accepted_at      timestamptz
);
create index invitations_org_idx on invitations(organization_id, status);
create index invitations_email_idx on invitations(lower(email));

alter table invitations enable row level security;

-- §4.4: owners of the org may list their pending invites (management UI).
-- The recipient's accept path goes through accept_invitation (SECURITY DEFINER),
-- which bypasses RLS using the token — the recipient never selects this table.
create policy invitations_select_owner on invitations
  for select to authenticated
  using (
    organization_id = current_organization_id()
    and exists (select 1 from users u where u.id = auth.uid() and u.role = 'owner')
  );

-- Deny all direct writes; mutations go through the RPCs below.
create policy invitations_no_direct_writes on invitations
  for all to authenticated using (false) with check (false);

-- ----- RPCs ----------------------------------------------------------------

-- Owner-only. Creates a pending invite scoped to the caller's org, supersedes any
-- prior pending invite for the same email, returns the token for the accept link.
create or replace function create_invitation(p_email text, p_role user_role_t default 'owner')
returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_org   uuid := current_organization_id();
  v_email text := lower(trim(p_email));
  v_token uuid;
begin
  if v_org is null then
    raise exception 'forbidden: no active organization';
  end if;
  if not exists (select 1 from users where id = auth.uid() and role = 'owner') then
    raise exception 'forbidden: only owners can invite';
  end if;
  if v_email = '' then
    raise exception 'invalid: email required';
  end if;
  if exists (
    select 1 from users
    where organization_id = v_org and lower(email) = v_email
  ) then
    raise exception 'already a member of this organization';
  end if;

  -- Supersede any outstanding pending invite for this email+org.
  update invitations
     set status = 'revoked'
   where organization_id = v_org and lower(email) = v_email and status = 'pending';

  insert into invitations (email, organization_id, role, inviter_user_id)
  values (v_email, v_org, p_role, auth.uid())
  returning token into v_token;

  return v_token;
end $$;

-- Callable by the (possibly brand-new) invited user. Verifies the caller's auth
-- email matches the invite, that it is pending and unexpired, then attaches the
-- caller to the inviting org in one transaction and marks the invite accepted.
create or replace function accept_invitation(p_token uuid)
returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_inv   invitations%rowtype;
  v_email text := lower(coalesce(auth.jwt() ->> 'email', ''));
begin
  select * into v_inv from invitations where token = p_token;
  if not found or v_inv.status <> 'pending' then
    raise exception 'invitation not found or already used';
  end if;
  if v_inv.expires_at <= now() then
    update invitations set status = 'expired' where id = v_inv.id;
    raise exception 'invitation expired';
  end if;
  if v_email = '' or v_email <> lower(v_inv.email) then
    raise exception 'invitation email mismatch';
  end if;

  insert into users (id, organization_id, email, role)
  values (auth.uid(), v_inv.organization_id, v_inv.email, v_inv.role)
  on conflict (id) do update
    set organization_id = excluded.organization_id,
        role            = excluded.role;

  update invitations
     set status = 'accepted', accepted_at = now()
   where id = v_inv.id;

  return v_inv.organization_id;
end $$;

-- Owner-only revoke of a pending invite.
create or replace function revoke_invitation(p_token uuid)
returns void
language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := current_organization_id();
begin
  if not exists (select 1 from users where id = auth.uid() and role = 'owner') then
    raise exception 'forbidden: only owners can revoke invites';
  end if;
  update invitations
     set status = 'revoked'
   where token = p_token and organization_id = v_org and status = 'pending';
end $$;

revoke all on function create_invitation(text, user_role_t) from public, anon;
revoke all on function accept_invitation(uuid) from public, anon;
revoke all on function revoke_invitation(uuid) from public, anon;
grant execute on function create_invitation(text, user_role_t) to authenticated;
grant execute on function accept_invitation(uuid) to authenticated;
grant execute on function revoke_invitation(uuid) to authenticated;
