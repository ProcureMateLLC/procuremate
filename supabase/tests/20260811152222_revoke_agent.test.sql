-- revoke_agent: a paired helper's bearer token can be invalidated from the app.
--
-- The property that matters is the one authenticateAgent depends on: after
-- revocation there is no token_hash to look the agent up by, so the credential
-- on that facility PC stops working. Everything else — history, cameras, the
-- ability to re-pair — must survive.

\i supabase/tests/setup.sql
begin;
select plan(9);

do $$
declare
  v_org uuid;
  v_owner uuid;
  v_staff uuid := gen_random_uuid();
  v_other_org uuid;
  v_other_owner uuid;
  v_agent uuid := gen_random_uuid();
  v_other_agent uuid := gen_random_uuid();
  v_location uuid := gen_random_uuid();
  v_room uuid := gen_random_uuid();
  v_camera uuid := gen_random_uuid();
begin
  set local role postgres;
  perform set_config('request.jwt.claim.role', 'service_role', true);
  select org_id, user_id into v_org, v_owner from test_make_camera_org('revoke_agent_org');
  select org_id, user_id into v_other_org, v_other_owner
    from test_make_camera_org('revoke_agent_neighbour');

  insert into auth.users
    (id, email, created_at, updated_at, raw_app_meta_data, raw_user_meta_data,
     is_super_admin, encrypted_password)
  values (v_staff, 'revoke-staff@example.test', now(), now(), '{}'::jsonb, '{}'::jsonb,
          false, '');
  insert into public.users (id, organization_id, email, name, role)
  values (v_staff, v_org, 'revoke-staff@example.test', 'Staff', 'staff');

  insert into public.agents
    (id, organization_id, name, token_hash, status, agent_version, last_heartbeat_at)
  values (v_agent, v_org, 'Front Desk PC', 'revoke-agent-live-hash', 'online', '0.1.11', now());
  insert into public.agents (id, organization_id, name, token_hash, status)
  values (v_other_agent, v_other_org, 'Neighbour PC', 'revoke-agent-neighbour-hash', 'online');

  insert into public.locations (id, organization_id, name)
  values (v_location, v_org, 'Revoke Test Building');
  insert into public.rooms (id, organization_id, location_id, name)
  values (v_room, v_org, v_location, 'Pantry');
  insert into public.cameras (
    id, organization_id, label, connection_type, status, agent_ref,
    needs_credentials, frame_egress_acknowledged_at, frame_egress_acknowledged_by
  ) values (
    v_camera, v_org, 'Revoke Camera', 'rtsp', 'active', v_agent, false, now(), v_owner
  );
  update public.cameras set room_id=v_room where id=v_camera;

  insert into public.inference_results
    (camera_id, organization_id, agent_ref, source_room_id, captured_at, status)
  values (v_camera, v_org, v_agent, v_room, now(), 'approved');

  perform set_config('test.revoke.org', v_org::text, true);
  perform set_config('test.revoke.owner', v_owner::text, true);
  perform set_config('test.revoke.staff', v_staff::text, true);
  perform set_config('test.revoke.other_owner', v_other_owner::text, true);
  perform set_config('test.revoke.agent', v_agent::text, true);
  perform set_config('test.revoke.other_agent', v_other_agent::text, true);
  perform set_config('test.revoke.camera', v_camera::text, true);
end $$;

select has_function('public', 'revoke_agent', array['uuid'],
  'revoke_agent(uuid) exists');

select ok(
  has_function_privilege('authenticated', 'public.revoke_agent(uuid)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.revoke_agent(uuid)', 'EXECUTE'),
  'revocation is reachable by signed-in admins and never by anon'
);

-- ---------------------------------------------------------------------------
-- Staff cannot revoke: this is fleet administration, and staff are read-only
-- for it everywhere else (remove_camera_safely uses the same predicate).
-- ---------------------------------------------------------------------------

do $$ begin perform test_set_auth_uid(current_setting('test.revoke.staff')::uuid); end $$;

select throws_ok(
  format($$select public.revoke_agent(%L::uuid)$$, current_setting('test.revoke.agent')),
  'forbidden: admin access required to revoke a Camera Helper',
  'a staff member cannot revoke a Camera Helper'
);

-- ---------------------------------------------------------------------------
-- Cross-org: an admin cannot reach a neighbouring organization's helper. It
-- must read as "not found", not "forbidden" — the caller should not learn that
-- the id exists.
-- ---------------------------------------------------------------------------

do $$ begin perform test_set_auth_uid(current_setting('test.revoke.other_owner')::uuid); end $$;

select throws_ok(
  format($$select public.revoke_agent(%L::uuid)$$, current_setting('test.revoke.agent')),
  'not found: agent',
  'an admin cannot revoke another organization''s helper'
);

do $$ begin set local role postgres; end $$;
select is(
  (select token_hash from public.agents
    where id = current_setting('test.revoke.agent')::uuid),
  'revoke-agent-live-hash',
  'the failed cross-org attempt left the credential intact'
);

-- ---------------------------------------------------------------------------
-- The admin revokes. The credential stops existing; the history does not.
-- ---------------------------------------------------------------------------

do $$
begin
  perform test_set_auth_uid(current_setting('test.revoke.owner')::uuid);
  perform public.revoke_agent(current_setting('test.revoke.agent')::uuid);
end $$;

do $$ begin set local role postgres; end $$;

select ok(
  (select token_hash is null and status = 'revoked'
     from public.agents where id = current_setting('test.revoke.agent')::uuid),
  'revocation clears the token hash authenticateAgent looks the agent up by'
);

select is(
  (select count(*)::integer from public.inference_results
    where agent_ref = current_setting('test.revoke.agent')::uuid),
  1,
  'the helper''s reported history survives revocation'
);

select is(
  (select agent_ref from public.cameras
    where id = current_setting('test.revoke.camera')::uuid),
  current_setting('test.revoke.agent')::uuid,
  'the cameras it was watching stay attributed to it'
);

-- ---------------------------------------------------------------------------
-- Idempotent: a retried request must not surface a failure for done work.
-- ---------------------------------------------------------------------------

do $$
begin
  perform test_set_auth_uid(current_setting('test.revoke.owner')::uuid);
  perform public.revoke_agent(current_setting('test.revoke.agent')::uuid);
end $$;

do $$ begin set local role postgres; end $$;

select is(
  (select status from public.agents
    where id = current_setting('test.revoke.agent')::uuid),
  'revoked',
  'revoking an already-revoked helper is a no-op, not an error'
);

rollback;
