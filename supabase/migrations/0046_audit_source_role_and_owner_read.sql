-- =============================================================================
-- Foundation Spec v2 §9 — audit completeness, part 1 of 2 (schema).
--
-- Adds the two spec fields the audit_log lacked (source, effective role), the
-- generic row-mutation actions the trigger in 0047 will use, and tightens read
-- access to owners (§9: "owners see their org's log, nothing else").
--
-- source granularity note: source defaults to 'api'. The 0047 trigger reads a
-- transaction-local GUC `app.audit_source` so vision/invoice/chat paths can tag
-- themselves; until those RPCs set it, API-originated writes log as 'api'
-- (honest — they came through the API). Finer tagging is a follow-up.
-- =============================================================================

create type audit_source_t as enum ('chat', 'manual', 'invoice', 'vision', 'api', 'internal');

alter table audit_log
  add column source audit_source_t not null default 'api',
  add column actor_role user_role_t;

-- Generic row-mutation actions for the automatic trigger (§9 action vocabulary).
alter type audit_action_t add value if not exists 'insert';
alter type audit_action_t add value if not exists 'update';
alter type audit_action_t add value if not exists 'soft_delete';

-- §9: owner-only read. Replaces the org-member-wide policy.
drop policy if exists "audit_log readable by org members" on audit_log;
create policy "audit_log readable by owners"
  on audit_log for select to authenticated
  using (
    organization_id = current_organization_id()
    and exists (select 1 from users u where u.id = auth.uid() and u.role = 'owner')
  );

-- Capture effective role on the existing curated-event writer too (no signature
-- change — callers are unaffected; the role is derived from the actor).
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
  if p_actor is not null and not exists (
    select 1 from users u where u.id = p_actor and u.organization_id = p_org
  ) then
    raise exception 'actor % is not a member of org %', p_actor, p_org;
  end if;

  insert into audit_log (
    organization_id, actor_user_id, actor_email, action,
    target_type, target_id, metadata, actor_role
  ) values (
    p_org, p_actor, p_actor_email, p_action,
    p_target_type, p_target_id, p_metadata,
    (select role from users where id = p_actor)
  ) returning id into v_id;
  return v_id;
end;
$$;
