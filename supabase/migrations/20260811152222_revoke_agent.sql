-- Cut off a Camera Helper's credentials from the web app.
--
-- Pairing mints a long-lived bearer token that lives in the OS keychain of one
-- facility PC and never expires. There was no way to invalidate it. A helper
-- machine that is replaced, repurposed, sold, or stolen keeps a working identity
-- for this organization indefinitely, and the only remedy was deleting the row
-- out of the database by hand — which also destroys the camera history hanging
-- off it, so in practice nobody would.
--
-- Revocation clears the token hash. `authenticateAgent` looks an agent up BY
-- that hash (apps/web/lib/agent/auth.ts), so the next request from that machine
-- 401s, which the helper already handles: it keeps its cameras, credentials and
-- queued evidence and re-enters pairing (Agent.prepare_for_relink). Revoking is
-- therefore reversible by re-pairing, and loses no evidence.
--
-- Deliberately NOT a delete: inference_results.agent_ref and cameras.agent_ref
-- point here, and the history of what a camera reported is worth more than a
-- tidy table. The row stays, marked, and stops being an identity.

create or replace function public.revoke_agent(p_agent_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_org uuid := public.current_organization_id();
  v_status text;
begin
  -- Same predicate as delete_camera_safely: this is camera-fleet administration,
  -- and staff are read-only for it.
  if v_org is null or public.is_owner_or_manager() is not true then
    raise exception 'forbidden: admin access required to revoke a Camera Helper';
  end if;

  select a.status
    into v_status
    from public.agents a
   where a.id = p_agent_id
     and a.organization_id = v_org
   for update;
  if not found then
    raise exception 'not found: agent';
  end if;

  -- Idempotent: revoking twice is a no-op rather than an error, so a double
  -- click or a retried request does not surface a failure for work already done.
  if v_status = 'revoked' then
    return;
  end if;

  update public.agents
     set token_hash = null,
         status = 'revoked',
         pairing_code = null,
         pairing_expires_at = null
   where id = p_agent_id
     and organization_id = v_org;
end;
$$;

comment on function public.revoke_agent(uuid) is
  'Invalidate a paired Camera Helper''s bearer token. Keeps the row so camera '
  'and inference history stay attributable. The helper re-pairs to come back.';

revoke execute on function public.revoke_agent(uuid) from public, anon;
grant execute on function public.revoke_agent(uuid) to authenticated;

notify pgrst, 'reload schema';
