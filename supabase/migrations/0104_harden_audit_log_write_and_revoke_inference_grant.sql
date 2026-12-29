-- =============================================================================
-- Security hardening (2026-06-25 infra audit).
--
-- 1) audit_log_write(): close a cross-tenant audit-log forgery gap.
--    The function is SECURITY DEFINER and EXECUTE-able by `authenticated` (the app
--    calls it with the user's session client, lib/audit/log.ts). Its only check
--    was "p_actor belongs to p_org" — and that was skipped entirely when
--    p_actor IS NULL. It never verified p_org against the caller's own org, so a
--    signed-in user could POST /rest/v1/rpc/audit_log_write with an arbitrary
--    p_org (and p_actor=null) and forge audit rows into ANY organization.
--
--    Fix: when invoked by an authenticated end user, the org and actor are taken
--    authoritatively from the session (current_organization_id() / auth.uid()) and
--    the client-supplied p_org/p_actor are ignored. current_organization_id()
--    returns NULL under the service role — the only context permitted to write an
--    audit row on behalf of another org (cron / agent ingestion) — so those callers
--    keep passing explicit values. No in-DB caller exists today (verified), and the
--    sole app caller already passes the correct session values, so this is
--    behaviour-preserving for legitimate callers.
--
-- 2) apply_inference_result(): revoke EXECUTE from `authenticated`.
--    It is only ever called by the on-site agent ingestion route
--    (app/api/agent/results/route.ts) via the service-role client. No
--    authenticated/user-JWT call path exists, so the grant was unused attack
--    surface. Keeps postgres + service_role.
-- =============================================================================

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
  v_caller_org uuid := current_organization_id();
  v_org uuid := p_org;
  v_actor uuid := p_actor;
begin
  -- Authenticated end user: org + actor are authoritative from the session.
  -- Never trust client-supplied p_org / p_actor in this context. The service
  -- role (current_organization_id() IS NULL) may still write on behalf of any
  -- org, e.g. cron or agent ingestion.
  if v_caller_org is not null then
    v_org := v_caller_org;
    v_actor := auth.uid();
  end if;

  -- Actor, when present, must belong to the (now authoritative) org.
  if v_actor is not null and not exists (
    select 1 from users u where u.id = v_actor and u.organization_id = v_org
  ) then
    raise exception 'actor % is not a member of org %', v_actor, v_org;
  end if;

  insert into audit_log (
    organization_id, actor_user_id, actor_email, action,
    target_type, target_id, metadata, actor_role
  ) values (
    v_org, v_actor, p_actor_email, p_action,
    p_target_type, p_target_id, p_metadata,
    (select role from users where id = v_actor)
  ) returning id into v_id;
  return v_id;
end;
$$;

revoke execute on function apply_inference_result(uuid) from authenticated;
