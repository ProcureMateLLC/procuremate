-- =============================================================================
-- Audit log of admin actions (separate from inventory_changes).
--
-- Captures who did what at a higher granularity than inventory deltas:
-- settings updates, team invites/removals, role changes, camera deletes,
-- AI cap changes, monitoring pause/resume.
--
-- Read-only for org members; writes happen through the audit_log_write()
-- helper which the API routes call after a successful mutation.
-- =============================================================================

create type audit_action_t as enum (
  'org_settings_updated',
  'monitoring_paused',
  'monitoring_resumed',
  'ai_cap_changed',
  'notification_prefs_updated',
  'team_member_invited',
  'team_member_removed',
  'team_role_changed',
  'camera_added',
  'camera_deleted',
  'zone_added',
  'zone_deleted',
  'inventory_item_deleted',
  'bulk_inventory_action',
  'invoice_uploaded',
  'donation_recorded',
  'review_event_decided'
);

create table audit_log (
  id uuid primary key default uuid_generate_v4(),
  organization_id uuid not null references organizations(id) on delete cascade,
  actor_user_id uuid references users(id) on delete set null,
  actor_email text,
  action audit_action_t not null,
  target_type text,
  target_id text,
  metadata jsonb,
  occurred_at timestamptz not null default now()
);
create index audit_log_org_time_idx on audit_log (organization_id, occurred_at desc);
create index audit_log_action_idx on audit_log (organization_id, action, occurred_at desc);

alter table audit_log enable row level security;

-- All authenticated org members can read their own org's audit log.
-- (Owner-only filtering is done in the app layer; readers might be
-- managers/staff for legitimate review.)
create policy "audit_log readable by org members"
  on audit_log for select to authenticated
  using (organization_id = current_organization_id());

-- Only the service role and the security-definer writer below can insert.
-- Direct user inserts are not allowed.
create policy "audit_log no direct inserts"
  on audit_log for insert to authenticated
  with check (false);

create or replace function audit_log_write(
  p_org uuid,
  p_actor uuid,
  p_actor_email text,
  p_action audit_action_t,
  p_target_type text default null,
  p_target_id text default null,
  p_metadata jsonb default null
) returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_id uuid;
begin
  -- Defense in depth: writer is invoked only by trusted server code, but we
  -- still validate the actor belongs to the target org if an actor was passed.
  if p_actor is not null and not exists (
    select 1 from users u where u.id = p_actor and u.organization_id = p_org
  ) then
    raise exception 'actor % is not a member of org %', p_actor, p_org;
  end if;

  insert into audit_log (
    organization_id, actor_user_id, actor_email, action,
    target_type, target_id, metadata
  ) values (
    p_org, p_actor, p_actor_email, p_action,
    p_target_type, p_target_id, p_metadata
  ) returning id into v_id;
  return v_id;
end;
$$;

grant execute on function audit_log_write(uuid, uuid, text, audit_action_t, text, text, jsonb) to authenticated;
