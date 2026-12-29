-- Staff-scoped administration RPCs for the internal dev dashboard.
--
-- WHY THESE EXIST
-- Every existing management function is scoped to the CALLER's own tenant:
-- remove_member() reads current_organization_id() (which reads auth.uid()) and
-- requires the caller to be an owner of that org. Called with the service-role
-- key there is no auth.uid(), so those functions correctly refuse. There is no
-- platform-admin concept anywhere in the schema.
--
-- Rather than have the internal dashboard write to tables directly — which
-- would bypass every guard the existing RPCs encode and leave the rules living
-- only in dashboard TypeScript — these functions take the org explicitly, keep
-- the guards in Postgres, and are callable ONLY by service_role.
--
-- INVARIANTS ENFORCED HERE, NOT IN THE CLIENT
--   1. Soft only. Nothing here deletes a row. The DELETE policy was dropped
--      deliberately (0110/0111) and stays dropped.
--   2. An organization can never be left without an active owner. This is the
--      guard that actually fires: most orgs have exactly one owner.
--   3. A user must genuinely belong to the org being acted on, so a mistyped id
--      cannot silently edit a different tenant.
--   4. Every mutation writes to audit_log with the operator's email and
--      metadata.via = 'devdash', so internal changes are distinguishable from
--      in-app ones. audit_log_write takes no source argument, hence metadata.
--
-- These are SECURITY DEFINER and cross-tenant by design. The grants at the
-- bottom are the security boundary: revoked from public/anon/authenticated,
-- granted to service_role only. Revoking from `authenticated` alone would be a
-- no-op while PUBLIC still held the grant, so PUBLIC is revoked explicitly.

-- ---------------------------------------------------------------------------
-- Internal guard: would this change strand the org without an active owner?
-- ---------------------------------------------------------------------------
create or replace function admin_assert_owner_remains(
  p_org uuid,
  p_excluding uuid
) returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not exists (
    select 1
      from users
     where organization_id = p_org
       and removed_at is null
       and role = 'owner'
       and id <> p_excluding
  ) then
    raise exception
      'refusing to leave organization % without an active owner', p_org
      using errcode = 'check_violation';
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- Change a user's role within their organization.
-- ---------------------------------------------------------------------------
create or replace function admin_set_user_role(
  p_org uuid,
  p_user uuid,
  p_role user_role_t,
  p_actor_email text
) returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_old user_role_t;
begin
  select role into v_old
    from users
   where id = p_user and organization_id = p_org and removed_at is null;

  if v_old is null then
    raise exception 'user % is not an active member of organization %', p_user, p_org
      using errcode = 'no_data_found';
  end if;

  if v_old = p_role then
    return; -- idempotent: nothing changed, so nothing to audit
  end if;

  -- Demoting the last owner would lock the tenant out of its own team screen.
  if v_old = 'owner' and p_role <> 'owner' then
    perform admin_assert_owner_remains(p_org, p_user);
  end if;

  update users set role = p_role where id = p_user;

  -- Casts are load-bearing: PL/pgSQL types a bare literal as `text`, and
  -- audit_log_write's 4th parameter is audit_action_t, so without the cast no
  -- overload matches and the call fails at RUN time (the body is not checked
  -- when the function is created). Same for the untyped NULL actor.
  perform audit_log_write(
    p_org, null::uuid, p_actor_email, 'team_role_changed'::audit_action_t,
    'user'::text, p_user::text,
    jsonb_build_object('from', v_old, 'to', p_role, 'via', 'devdash')
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- Soft-remove or restore a user. Never deletes.
-- ---------------------------------------------------------------------------
create or replace function admin_set_user_removed(
  p_org uuid,
  p_user uuid,
  p_removed boolean,
  p_actor_email text
) returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_role user_role_t;
  v_already boolean;
begin
  select role, removed_at is not null into v_role, v_already
    from users
   where id = p_user and organization_id = p_org;

  if v_role is null then
    raise exception 'user % is not a member of organization %', p_user, p_org
      using errcode = 'no_data_found';
  end if;

  if v_already = p_removed then
    return; -- already in the requested state
  end if;

  if p_removed and v_role = 'owner' then
    perform admin_assert_owner_remains(p_org, p_user);
  end if;

  update users
     set removed_at = case when p_removed then now() else null end,
         removed_by = null -- the actor is an internal operator, not a tenant user
   where id = p_user;

  perform audit_log_write(
    p_org, null::uuid, p_actor_email,
    (case when p_removed then 'team_member_removed' else 'update' end)::audit_action_t,
    'user'::text, p_user::text,
    jsonb_build_object('removed', p_removed, 'role', v_role, 'via', 'devdash')
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- Move a user to a different organization.
-- ---------------------------------------------------------------------------
create or replace function admin_move_user(
  p_user uuid,
  p_to_org uuid,
  p_actor_email text
) returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_from uuid;
  v_role user_role_t;
begin
  select organization_id, role into v_from, v_role
    from users
   where id = p_user and removed_at is null;

  if v_from is null then
    raise exception 'user % is not an active user', p_user
      using errcode = 'no_data_found';
  end if;

  if v_from = p_to_org then
    return;
  end if;

  if not exists (
    select 1 from organizations where id = p_to_org and deleted_at is null
  ) then
    raise exception 'destination organization % does not exist or is deleted', p_to_org
      using errcode = 'no_data_found';
  end if;

  if v_role = 'owner' then
    perform admin_assert_owner_remains(v_from, p_user);
  end if;

  -- home_location_id points at a location in the OLD org; carrying it across
  -- would leave a cross-tenant dangling reference.
  update users
     set organization_id = p_to_org,
         home_location_id = null
   where id = p_user;

  -- Audited in both tenants: each org's trail should show the change.
  perform audit_log_write(
    v_from, null::uuid, p_actor_email, 'update'::audit_action_t,
    'user'::text, p_user::text,
    jsonb_build_object('moved_to', p_to_org, 'role', v_role, 'via', 'devdash')
  );
  perform audit_log_write(
    p_to_org, null::uuid, p_actor_email, 'update'::audit_action_t,
    'user'::text, p_user::text,
    jsonb_build_object('moved_from', v_from, 'role', v_role, 'via', 'devdash')
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- Create the missing app profile for an existing auth account.
--
-- There is no trigger on auth.users, so a signup that never completes
-- provisioning leaves an auth account with no profile. This is the repair.
-- ---------------------------------------------------------------------------
create or replace function admin_provision_user(
  p_auth_user uuid,
  p_org uuid,
  p_role user_role_t,
  p_actor_email text
) returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_email text;
begin
  select email into v_email from auth.users where id = p_auth_user;
  if v_email is null then
    raise exception 'no auth account %', p_auth_user using errcode = 'no_data_found';
  end if;

  if exists (select 1 from users where id = p_auth_user) then
    raise exception 'user % already has a profile', p_auth_user
      using errcode = 'unique_violation';
  end if;

  if not exists (
    select 1 from organizations where id = p_org and deleted_at is null
  ) then
    raise exception 'organization % does not exist or is deleted', p_org
      using errcode = 'no_data_found';
  end if;

  insert into users (id, email, role, organization_id)
  values (p_auth_user, v_email, p_role, p_org);

  perform audit_log_write(
    p_org, null::uuid, p_actor_email, 'team_member_invited'::audit_action_t,
    'user'::text, p_auth_user::text,
    jsonb_build_object('role', p_role, 'provisioned_from_auth', true, 'via', 'devdash')
  );

  return p_auth_user;
end;
$$;

-- ---------------------------------------------------------------------------
-- Update organization status fields. NULL means "leave unchanged".
-- ---------------------------------------------------------------------------
create or replace function admin_set_org_status(
  p_org uuid,
  p_billing_status text,
  p_onboarding_status onboarding_status_t,
  p_monitoring_paused boolean,
  p_actor_email text
) returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_was_paused boolean;
begin
  select monitoring_paused into v_was_paused
    from organizations where id = p_org;

  if not found then
    raise exception 'organization % does not exist', p_org using errcode = 'no_data_found';
  end if;

  -- billing_status is a free-text column, so the allowlist lives here. These
  -- are Stripe's subscription statuses; anything else is a typo, and failing
  -- loudly beats writing a value no surface knows how to render.
  if p_billing_status is not null and p_billing_status not in (
    'active', 'trialing', 'past_due', 'canceled',
    'incomplete', 'incomplete_expired', 'unpaid', 'paused'
  ) then
    raise exception 'unsupported billing_status %', p_billing_status
      using errcode = 'check_violation';
  end if;

  update organizations
     set billing_status    = coalesce(p_billing_status, billing_status),
         onboarding_status = coalesce(p_onboarding_status, onboarding_status),
         monitoring_paused = coalesce(p_monitoring_paused, monitoring_paused)
   where id = p_org;

  perform audit_log_write(
    p_org, null::uuid, p_actor_email, 'org_settings_updated'::audit_action_t,
    'organization'::text, p_org::text,
    jsonb_build_object(
      'billing_status', p_billing_status,
      'onboarding_status', p_onboarding_status,
      'monitoring_paused', p_monitoring_paused,
      'via', 'devdash'
    )
  );

  -- Pausing monitoring has its own audit vocabulary; emit it when it changed.
  if p_monitoring_paused is not null and p_monitoring_paused is distinct from v_was_paused then
    perform audit_log_write(
      p_org, null::uuid, p_actor_email,
      (case when p_monitoring_paused then 'monitoring_paused' else 'monitoring_resumed' end)::audit_action_t,
      'organization'::text, p_org::text,
      jsonb_build_object('via', 'devdash')
    );
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- Soft-delete or restore an organization. Never deletes.
-- ---------------------------------------------------------------------------
create or replace function admin_set_org_deleted(
  p_org uuid,
  p_deleted boolean,
  p_actor_email text
) returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_already boolean;
begin
  select deleted_at is not null into v_already
    from organizations where id = p_org;

  if not found then
    raise exception 'organization % does not exist', p_org using errcode = 'no_data_found';
  end if;

  if v_already = p_deleted then
    return;
  end if;

  update organizations
     set deleted_at = case when p_deleted then now() else null end
   where id = p_org;

  perform audit_log_write(
    p_org, null::uuid, p_actor_email,
    (case when p_deleted then 'soft_delete' else 'update' end)::audit_action_t,
    'organization'::text, p_org::text,
    jsonb_build_object('deleted', p_deleted, 'via', 'devdash')
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- Grants ARE the security boundary for these functions.
--
-- PUBLIC is revoked explicitly: `revoke ... from authenticated` alone does
-- nothing while PUBLIC holds EXECUTE, which is the default for new functions.
-- ---------------------------------------------------------------------------
revoke all on function admin_assert_owner_remains(uuid, uuid) from public, anon, authenticated;
revoke all on function admin_set_user_role(uuid, uuid, user_role_t, text) from public, anon, authenticated;
revoke all on function admin_set_user_removed(uuid, uuid, boolean, text) from public, anon, authenticated;
revoke all on function admin_move_user(uuid, uuid, text) from public, anon, authenticated;
revoke all on function admin_provision_user(uuid, uuid, user_role_t, text) from public, anon, authenticated;
revoke all on function admin_set_org_status(uuid, text, onboarding_status_t, boolean, text) from public, anon, authenticated;
revoke all on function admin_set_org_deleted(uuid, boolean, text) from public, anon, authenticated;

grant execute on function admin_set_user_role(uuid, uuid, user_role_t, text) to service_role;
grant execute on function admin_set_user_removed(uuid, uuid, boolean, text) to service_role;
grant execute on function admin_move_user(uuid, uuid, text) to service_role;
grant execute on function admin_provision_user(uuid, uuid, user_role_t, text) to service_role;
grant execute on function admin_set_org_status(uuid, text, onboarding_status_t, boolean, text) to service_role;
grant execute on function admin_set_org_deleted(uuid, boolean, text) to service_role;
-- admin_assert_owner_remains is an internal helper and is deliberately NOT
-- granted here. Note that Supabase's default privileges still hand service_role
-- EXECUTE on new functions in public, so service_role can reach it — harmless,
-- since it only raises or returns void, but worth stating rather than implying
-- it is unreachable.

comment on function admin_set_user_role(uuid, uuid, user_role_t, text) is
  'Internal staff RPC. Cross-tenant by design; service_role only. Refuses to demote an org''s last owner.';
comment on function admin_set_user_removed(uuid, uuid, boolean, text) is
  'Internal staff RPC. Soft-removes or restores a user; never deletes. Refuses to remove an org''s last owner.';
comment on function admin_move_user(uuid, uuid, text) is
  'Internal staff RPC. Moves a user between orgs, clearing home_location_id to avoid a cross-tenant dangling reference.';
comment on function admin_provision_user(uuid, uuid, user_role_t, text) is
  'Internal staff RPC. Creates the missing public.users profile for an existing auth account.';
comment on function admin_set_org_status(uuid, text, onboarding_status_t, boolean, text) is
  'Internal staff RPC. NULL arguments leave a field unchanged. billing_status is allowlisted to Stripe statuses.';
comment on function admin_set_org_deleted(uuid, boolean, text) is
  'Internal staff RPC. Soft-deletes or restores an organization; never deletes.';
