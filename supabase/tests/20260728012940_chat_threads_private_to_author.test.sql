\i supabase/tests/setup.sql
begin;
select plan(6);

-- Two users in the SAME org. Cross-org isolation is already covered elsewhere;
-- what this file pins is the new intra-org boundary: one member must not read
-- another member's Argus conversation, even though they share a tenant.
--
-- Every deny assertion is paired with the author's own positive read. Without
-- those, a policy that denied everyone — including the author, which would break
-- chat entirely — would still pass.
do $$
declare v_org uuid; v_author uuid; v_peer uuid; v_thread uuid;
begin
  set local role postgres;
  select org_id, user_id into v_org, v_author from test_make_org('chatpriv');
  v_peer := gen_random_uuid();
  insert into auth.users
    (id, email, created_at, updated_at, raw_app_meta_data, raw_user_meta_data,
     is_super_admin, encrypted_password)
    values (v_peer, 'chatpriv_peer@example.test', now(), now(), '{}'::jsonb,
            '{}'::jsonb, false, '');
  insert into users (id, organization_id, email, name, role)
    values (v_peer, v_org, 'chatpriv_peer@example.test', 'Peer', 'manager');

  -- Seed the thread and message as the table owner so the fixture does not
  -- depend on the very policies under test.
  insert into chat_threads (organization_id, created_by, title)
    values (v_org, v_author, 'Private thread') returning id into v_thread;
  insert into chat_messages (thread_id, organization_id, role, content)
    values (v_thread, v_org, 'user', 'how many gloves do we have');

  perform set_config('test.thread_id', v_thread::text, true);
  perform set_config('test.author_uid', v_author::text, true);
  perform set_config('test.peer_uid', v_peer::text, true);

  perform test_set_auth_uid(v_author);
end $$;

-- ── The author sees their own conversation (positive control) ──────────────
select is(
  (select count(*)::int from chat_threads
    where id = current_setting('test.thread_id')::uuid),
  1,
  'the author can read their own thread'
);

select is(
  (select count(*)::int from chat_messages
    where thread_id = current_setting('test.thread_id')::uuid),
  1,
  'the author can read their own messages'
);

-- ── A peer in the same org sees nothing ────────────────────────────────────
do $$
begin
  set local role postgres;
  perform test_set_auth_uid(current_setting('test.peer_uid')::uuid);
end $$;

select is(
  (select count(*)::int from chat_threads
    where id = current_setting('test.thread_id')::uuid),
  0,
  'a same-org peer cannot read another member''s thread'
);

select is(
  (select count(*)::int from chat_messages
    where thread_id = current_setting('test.thread_id')::uuid),
  0,
  'a same-org peer cannot read another member''s messages'
);

-- A peer must not be able to write INTO someone else's thread either: the old
-- insert policy checked only the org, so this was previously allowed.
select throws_ok(
  format(
    'insert into chat_messages (thread_id, organization_id, role, content)
       values (%L, (select organization_id from users where id = %L), ''user'', ''injected'')',
    current_setting('test.thread_id'),
    current_setting('test.peer_uid')
  ),
  '42501',
  null,
  'a same-org peer cannot insert a message into another member''s thread'
);

-- ...and cannot quietly retitle it. A data-modifying CTE is only legal at the
-- top level, so run the UPDATE as its own statement and assert on the row it
-- targeted: RLS makes it match nothing, so the title is unchanged.
update chat_threads set title = 'hijacked'
 where id = current_setting('test.thread_id')::uuid;

do $$
begin
  set local role postgres;
end $$;

select is(
  (select title from chat_threads
    where id = current_setting('test.thread_id')::uuid),
  'Private thread',
  'a same-org peer cannot update another member''s thread'
);

select * from finish();
rollback;
