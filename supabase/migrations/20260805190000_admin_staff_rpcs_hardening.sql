-- Hardening for the staff admin RPCs added in 20260805172400.
--
-- Four defects found by review, two of them verified by execution against a
-- rolled-back transaction on production. The RPCs had never mutated prod when
-- these were found (0 of 84,395 audit rows carried metadata.via = 'devdash'),
-- so nothing needs repairing — only the functions.
--
-- 1. NULL BOOLEAN SILENTLY REINSTATED A TENANT.
--    `if v_already = p_deleted then return; end if;` yields NULL (not true) for
--    a NULL argument, so the early return was skipped; then
--    `case when p_deleted then now() else null end` fell through to ELSE and
--    CLEARED deleted_at. Verified: passing p_deleted => NULL against a
--    soft-deleted org un-deleted it. A dashboard form with an uninitialised
--    checkbox sends JSON null, so this was reachable from the UI. The user
--    variant was worse: a NULL p_removed also skipped the last-owner guard,
--    because `NULL and v_role = 'owner'` is NULL and the branch is not taken.
--    Both now reject NULL explicitly. (admin_set_user_role was never affected —
--    users.role is NOT NULL, so a null role failed loudly with 23502.)
--
-- 2. HALF THE AUDIT ROWS DENIED THEIR OWN ORIGIN.
--    public.users carries an AFTER INSERT OR UPDATE trigger (trg_audit_row)
--    that already writes an audit_log row. Every users-touching RPC therefore
--    emitted TWO rows: the trigger's and the explicit one. Under service_role
--    auth.uid() is null, so the trigger's row landed as actor_user_id NULL with
--    source 'api' — indistinguishable from an ordinary in-app change with a
--    missing actor, which is precisely what invariant #4 of the original
--    migration promised could not happen. tr_audit_row already reads
--    `current_setting('app.audit_source')` and audit_source_t already contains
--    'internal', so setting it makes the trigger's row self-identify. The
--    explicit rows are kept: they carry the action vocabulary and the operator
--    email that the trigger cannot know.
--
-- 3. THE UPDATE DROPPED THE ORG FILTER THE SELECT USED.
--    Membership was checked with `where id = p_user and organization_id = p_org`
--    but mutated with `where id = p_user`. A concurrent admin_move_user between
--    the two would mutate and audit a user under a tenant they had already left.
--    Cross-tenant writes are a P0 in this codebase; the filter is now carried
--    through to every UPDATE.
--
-- 4. LAST-OWNER GUARD WAS A TOCTOU.
--    admin_assert_owner_remains reads without locking and the caller updates
--    afterwards, so two concurrent demotions of two different owners of the same
--    org could each observe the other, both pass, and leave the org with zero
--    active owners — unrecoverable through any in-app path, since
--    current_organization_id() requires an active user. Not reachable today
--    (every org in prod has exactly one active owner) but live the moment a
--    customer adds a second. Fixed with a per-org advisory lock rather than
--    `for update` on the user rows: row locks here would have A holding owner2
--    while B holds owner1, and deadlock. This mirrors the serialisation the repo
--    already applies in 20260722120100_transfer_row_locks and
--    20260722123100_inference_review_row_locks.

-- ---------------------------------------------------------------------------
-- Shared preamble for every mutating RPC: serialise per-org and label the
-- trigger's audit row as internal.
-- ---------------------------------------------------------------------------
create or replace function admin_begin_org_change(p_org uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  -- Serialises all admin mutations touching this org for the rest of the
  -- transaction. Released automatically at commit or rollback.
  perform pg_advisory_xact_lock(hashtext(p_org::text));
  -- Consumed by tr_audit_row so its row does not masquerade as an in-app change.
  perform set_config('app.audit_source', 'internal', true);
end;
$$;

create or replace function admin_set_user_role(
  p_org uuid, p_user uuid, p_role user_role_t, p_actor_email text
) returns void language plpgsql security definer set search_path = public as $$
declare v_old user_role_t;
begin
  perform admin_begin_org_change(p_org);

  select role into v_old from users
   where id = p_user and organization_id = p_org and removed_at is null;
  if v_old is null then
    raise exception 'user % is not an active member of organization %', p_user, p_org
      using errcode = 'no_data_found';
  end if;
  if v_old = p_role then return; end if;
  if v_old = 'owner' and p_role <> 'owner' then
    perform admin_assert_owner_remains(p_org, p_user);
  end if;

  update users set role = p_role
   where id = p_user and organization_id = p_org;

  perform audit_log_write(
    p_org, null::uuid, p_actor_email, 'team_role_changed'::audit_action_t,
    'user'::text, p_user::text,
    jsonb_build_object('from', v_old, 'to', p_role, 'via', 'devdash'));
end; $$;

create or replace function admin_set_user_removed(
  p_org uuid, p_user uuid, p_removed boolean, p_actor_email text
) returns void language plpgsql security definer set search_path = public as $$
declare v_role user_role_t; v_already boolean;
begin
  if p_removed is null then
    raise exception 'p_removed is required; NULL would clear removed_at and bypass the owner guard'
      using errcode = 'null_value_not_allowed';
  end if;
  perform admin_begin_org_change(p_org);

  select role, removed_at is not null into v_role, v_already
    from users where id = p_user and organization_id = p_org;
  if v_role is null then
    raise exception 'user % is not a member of organization %', p_user, p_org
      using errcode = 'no_data_found';
  end if;
  if v_already = p_removed then return; end if;
  if p_removed and v_role = 'owner' then
    perform admin_assert_owner_remains(p_org, p_user);
  end if;

  update users
     set removed_at = case when p_removed then now() else null end,
         removed_by = null
   where id = p_user and organization_id = p_org;

  perform audit_log_write(
    p_org, null::uuid, p_actor_email,
    (case when p_removed then 'team_member_removed' else 'update' end)::audit_action_t,
    'user'::text, p_user::text,
    jsonb_build_object('removed', p_removed, 'role', v_role, 'via', 'devdash'));
end; $$;

create or replace function admin_move_user(
  p_user uuid, p_to_org uuid, p_actor_email text
) returns void language plpgsql security definer set search_path = public as $$
declare v_from uuid; v_role user_role_t; v_open int;
begin
  select organization_id, role into v_from, v_role
    from users where id = p_user and removed_at is null;
  if v_from is null then
    raise exception 'user % is not an active user', p_user using errcode = 'no_data_found';
  end if;
  if v_from = p_to_org then return; end if;

  -- Lock both tenants, lowest id first so two concurrent moves in opposite
  -- directions cannot deadlock against each other.
  perform admin_begin_org_change(least(v_from, p_to_org));
  perform admin_begin_org_change(greatest(v_from, p_to_org));

  if not exists (select 1 from organizations where id = p_to_org and deleted_at is null) then
    raise exception 'destination organization % does not exist or is deleted', p_to_org
      using errcode = 'no_data_found';
  end if;
  if v_role = 'owner' then
    perform admin_assert_owner_remains(v_from, p_user);
  end if;

  -- Open stock requests addressed to this user become permanently unactionable
  -- after the move: they stay in the source org, which the user can no longer
  -- read, and the source org can no longer resolve the name. Refuse rather than
  -- strand them silently — this is a rare repair operation, so an explicit
  -- resolve-first is cheaper than invisible orphans.
  -- Unresolved states of request_status_t: requested / approved / in_transit.
  -- received, denied and cancelled are terminal and safe to leave behind.
  select count(*) into v_open
    from stock_requests
   where recipient_user_id = p_user
     and organization_id = v_from
     and status in ('requested', 'approved', 'in_transit');
  if v_open > 0 then
    raise exception
      'user % has % open stock request(s) in organization %; resolve or reassign them before moving',
      p_user, v_open, v_from
      using errcode = 'foreign_key_violation';
  end if;

  update users set organization_id = p_to_org, home_location_id = null
   where id = p_user and organization_id = v_from;

  perform audit_log_write(
    v_from, null::uuid, p_actor_email, 'update'::audit_action_t,
    'user'::text, p_user::text,
    jsonb_build_object('moved_to', p_to_org, 'role', v_role, 'via', 'devdash'));
  perform audit_log_write(
    p_to_org, null::uuid, p_actor_email, 'update'::audit_action_t,
    'user'::text, p_user::text,
    jsonb_build_object('moved_from', v_from, 'role', v_role, 'via', 'devdash'));
end; $$;

create or replace function admin_provision_user(
  p_auth_user uuid, p_org uuid, p_role user_role_t, p_actor_email text
) returns uuid language plpgsql security definer set search_path = public as $$
declare v_email text;
begin
  perform admin_begin_org_change(p_org);

  select email into v_email from auth.users where id = p_auth_user;
  if v_email is null then
    raise exception 'no auth account %', p_auth_user using errcode = 'no_data_found';
  end if;
  if exists (select 1 from users where id = p_auth_user) then
    raise exception 'user % already has a profile', p_auth_user using errcode = 'unique_violation';
  end if;
  if not exists (select 1 from organizations where id = p_org and deleted_at is null) then
    raise exception 'organization % does not exist or is deleted', p_org using errcode = 'no_data_found';
  end if;

  insert into users (id, email, role, organization_id) values (p_auth_user, v_email, p_role, p_org);

  -- Close the invitation this account most likely died halfway through. Left
  -- pending, it keeps showing on the team screen and makes create_invitation
  -- raise 'already a member' for the same address.
  update invitations
     set status = 'accepted', accepted_at = now()
   where organization_id = p_org
     and lower(email) = lower(v_email)
     and status = 'pending';

  perform audit_log_write(
    p_org, null::uuid, p_actor_email, 'team_member_invited'::audit_action_t,
    'user'::text, p_auth_user::text,
    jsonb_build_object('role', p_role, 'provisioned_from_auth', true, 'via', 'devdash'));
  return p_auth_user;
end; $$;

create or replace function admin_set_org_status(
  p_org uuid, p_billing_status text, p_onboarding_status onboarding_status_t,
  p_monitoring_paused boolean, p_actor_email text
) returns void language plpgsql security definer set search_path = public as $$
declare v_was_paused boolean;
begin
  perform admin_begin_org_change(p_org);

  select monitoring_paused into v_was_paused from organizations where id = p_org;
  if not found then
    raise exception 'organization % does not exist', p_org using errcode = 'no_data_found';
  end if;
  -- Mirrors organizations_billing_status_check exactly. The original list was
  -- Stripe's subscription statuses, which is NOT what this column holds: four
  -- of them ('incomplete','incomplete_expired','unpaid','paused') passed this
  -- guard and then hit the CHECK as a raw 23514, and 'locked' -- the real,
  -- in-use paywall state -- was rejected here as a typo, so the dashboard
  -- could never lock an organization.
  if p_billing_status is not null and p_billing_status not in (
    'trialing','active','past_due','canceled','locked'
  ) then
    raise exception 'unsupported billing_status % (expected trialing|active|past_due|canceled|locked)',
      p_billing_status using errcode = 'check_violation';
  end if;

  -- NULL genuinely means "leave unchanged" here, and coalesce delivers that.
  update organizations
     set billing_status    = coalesce(p_billing_status, billing_status),
         onboarding_status = coalesce(p_onboarding_status, onboarding_status),
         monitoring_paused = coalesce(p_monitoring_paused, monitoring_paused)
   where id = p_org;

  perform audit_log_write(
    p_org, null::uuid, p_actor_email, 'org_settings_updated'::audit_action_t,
    'organization'::text, p_org::text,
    jsonb_build_object('billing_status', p_billing_status,
      'onboarding_status', p_onboarding_status,
      'monitoring_paused', p_monitoring_paused, 'via', 'devdash'));

  if p_monitoring_paused is not null and p_monitoring_paused is distinct from v_was_paused then
    perform audit_log_write(
      p_org, null::uuid, p_actor_email,
      (case when p_monitoring_paused then 'monitoring_paused' else 'monitoring_resumed' end)::audit_action_t,
      'organization'::text, p_org::text, jsonb_build_object('via', 'devdash'));
  end if;
end; $$;

create or replace function admin_set_org_deleted(
  p_org uuid, p_deleted boolean, p_actor_email text
) returns void language plpgsql security definer set search_path = public as $$
declare v_already boolean;
begin
  if p_deleted is null then
    raise exception 'p_deleted is required; NULL would clear deleted_at and reinstate the tenant'
      using errcode = 'null_value_not_allowed';
  end if;
  perform admin_begin_org_change(p_org);

  select deleted_at is not null into v_already from organizations where id = p_org;
  if not found then
    raise exception 'organization % does not exist', p_org using errcode = 'no_data_found';
  end if;
  if v_already = p_deleted then return; end if;

  update organizations set deleted_at = case when p_deleted then now() else null end where id = p_org;

  perform audit_log_write(
    p_org, null::uuid, p_actor_email,
    (case when p_deleted then 'soft_delete' else 'update' end)::audit_action_t,
    'organization'::text, p_org::text,
    jsonb_build_object('deleted', p_deleted, 'via', 'devdash'));
end; $$;

revoke all on function admin_begin_org_change(uuid) from public, anon, authenticated;
