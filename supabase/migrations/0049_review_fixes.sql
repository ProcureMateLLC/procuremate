-- =============================================================================
-- Foundation Spec v2 — /review fixes (security + correctness found in pre-landing
-- review of 0042–0048).
--
-- 1. create_invitation: validate role IN (manager, staff) inside the SECURITY
--    DEFINER function — the route guard was bypassable by calling the RPC
--    directly with p_role='owner' (privilege escalation).
-- 2. accept_invitation / create_org_from_onboarding: clear removed_at on the
--    users upsert — a re-invited/re-onboarded member was staying soft-removed and
--    locked out (current_organization_id filters removed_at is null).
-- 3. accept_invitation: reject when the caller is an active member of a DIFFERENT
--    org — single-org accept would silently move them and orphan their old org.
-- 4. create_org_from_onboarding: per-user advisory lock so a concurrent
--    double-submit can't create two orgs (the orphan bug this RPC exists to kill).
-- 5. Drop the audit row-trigger from camera_events + cameras — per-detection /
--    per-heartbeat volume would balloon audit_log; mutation accountability for
--    those lives in the camera-event rows + accept_vision_detection path.
-- 6. Index the new FK columns (consistency with 0038, silences the Supabase
--    unindexed_foreign_keys advisor).
-- =============================================================================

-- (1) create_invitation — role validated in-function; default no longer 'owner'.
create or replace function create_invitation(p_email text, p_role user_role_t default 'staff')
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

-- (2)(3) accept_invitation — clear removed_at on re-add; block cross-org accept.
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
  -- Single-org: an active member of a DIFFERENT org must leave it first.
  -- Accepting would otherwise silently repoint their one org and orphan the old.
  if exists (
    select 1 from users
    where id = auth.uid() and removed_at is null and organization_id <> v_inv.organization_id
  ) then
    raise exception 'already a member of another organization';
  end if;

  insert into users (id, organization_id, email, role)
  values (auth.uid(), v_inv.organization_id, v_inv.email, v_inv.role)
  on conflict (id) do update
    set organization_id = excluded.organization_id,
        role            = excluded.role,
        removed_at      = null,
        removed_by      = null;

  update invitations
     set status = 'accepted', accepted_at = now()
   where id = v_inv.id;

  return v_inv.organization_id;
end $$;

-- (2)(4) create_org_from_onboarding — advisory lock + clear removed_at on upsert.
create or replace function create_org_from_onboarding(
  p_name              text,
  p_vertical          vertical_t,
  p_vertical_subtype  text default null,
  p_size_metric       text default null,
  p_city              text default null,
  p_state             text default null,
  p_optimization_mode text default 'smart'
) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_uid      uuid := auth.uid();
  v_email    text := lower(coalesce(auth.jwt() ->> 'email', ''));
  v_org_id   uuid;
  v_existing uuid;
  v_mode     text := coalesce(nullif(trim(p_optimization_mode), ''), 'smart');
begin
  if v_uid is null then
    raise exception 'forbidden: not authenticated';
  end if;
  -- Serialize concurrent creates for the same user so a double-submit can't
  -- insert two organizations before the existing-org guard sees the first.
  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 0));
  if p_name is null or trim(p_name) = '' then
    raise exception 'invalid: organization name required';
  end if;

  select organization_id into v_existing
    from users where id = v_uid and removed_at is null;
  if v_existing is not null then
    return v_existing;
  end if;

  insert into organizations (
    name, vertical, vertical_subtype, size_metric, city, state,
    onboarding_status, vendor_universe_status
  ) values (
    trim(p_name), p_vertical, p_vertical_subtype, p_size_metric, p_city, p_state,
    'org_created', 'pending'
  ) returning id into v_org_id;

  insert into users (id, organization_id, email, role)
  values (v_uid, v_org_id, v_email, 'owner')
  on conflict (id) do update
    set organization_id = excluded.organization_id,
        role            = 'owner',
        removed_at      = null,
        removed_by      = null;

  update organizations
     set created_by = v_uid,
         slug = regexp_replace(lower(trim(p_name)), '[^a-z0-9]+', '-', 'g')
                || '-' || substr(v_org_id::text, 1, 8)
   where id = v_org_id;

  insert into org_settings (organization_id, key, value) values
    (v_org_id, 'vision.confidence_high_threshold', '0.85'::jsonb),
    (v_org_id, 'vision.confidence_medium_threshold', '0.6'::jsonb),
    (v_org_id, 'recommendation.stale_window', '"14 days"'::jsonb),
    (v_org_id, 'recommendation.dismiss_resurface', '"30 days"'::jsonb),
    (v_org_id, 'optimization.default_mode', to_jsonb(v_mode))
  on conflict (organization_id, key) do nothing;

  return v_org_id;
end $$;

-- (5) Stop auditing the two high-volume tables (per-detection / per-heartbeat).
drop trigger if exists trg_audit_row on camera_events;
drop trigger if exists trg_audit_row on cameras;

-- (6) Index the new FK columns.
create index if not exists users_removed_by_idx on users(removed_by);
create index if not exists organizations_deleted_by_idx on organizations(deleted_by);
create index if not exists organizations_created_by_idx on organizations(created_by);
create index if not exists invitations_inviter_idx on invitations(inviter_user_id);
