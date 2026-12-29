\i supabase/tests/setup.sql
begin;
select plan(4);

-- ---------------------------------------------------------------------------
-- Regression: the trusted confirm writer must still be able to downgrade a
-- claim to a failed receipt. The 2026-10-23 security fix moves that write to the
-- scoped server seam; public clients must never modify stored receipts.
-- ---------------------------------------------------------------------------

-- Fixtures (postgres role — bypasses RLS for direct seed inserts).
do $$
declare
  v_org_acme  uuid; v_user_acme uuid;
  v_org_beta  uuid; v_user_beta uuid;
begin
  select org_id, user_id into v_org_acme, v_user_acme from test_make_org('acme');
  select org_id, user_id into v_org_beta, v_user_beta from test_make_org('beta');

  insert into chat_threads (id, organization_id, created_by, title)
    values ('00000000-0000-0000-0000-0000000c0001'::uuid, v_org_acme, v_user_acme, 'T');
  insert into chat_messages (id, thread_id, organization_id, role, content, payload)
    values ('00000000-0000-0000-0000-0000000c0002'::uuid,
            '00000000-0000-0000-0000-0000000c0001'::uuid,
            v_org_acme, 'assistant', 'original',
            '{"kind":"receipt","status":"confirmed","proposalRef":"x"}'::jsonb);
end $$;

-- 1) No direct public-client UPDATE path remains.
select is(
  (select count(*)::int from pg_policies
     where schemaname = 'public' and tablename = 'chat_messages' and cmd = 'UPDATE'),
  0,
  'chat_messages has no client UPDATE policy'
);

-- 2) The trusted server can persist the failure downgrade after route checks.
do $$
begin
  set local role service_role;
  update chat_messages
     set content = 'downgraded',
         payload = jsonb_set(payload, '{status}', '"failed"')
   where id = '00000000-0000-0000-0000-0000000c0002'::uuid;
end $$;
set local role postgres;

select is(
  (select content from chat_messages where id = '00000000-0000-0000-0000-0000000c0002'::uuid),
  'downgraded',
  'trusted server can downgrade a claim to a failed receipt'
);

-- 3) A same-org authenticated author cannot rewrite a trusted receipt.
do $$
declare v_user uuid;
begin
  v_user := (select id from users where organization_id = (select id from organizations where name = 'acme') limit 1);
  perform test_set_auth_uid(v_user);
end $$;
select throws_ok($$update chat_messages set content='hacked' where id='00000000-0000-0000-0000-0000000c0002'::uuid$$,
  '42501', null, 'the author cannot rewrite a trusted receipt');
set local role postgres;

select is(
  (select content from chat_messages where id = '00000000-0000-0000-0000-0000000c0002'::uuid),
  'downgraded',
  'denied receipt update leaves the server result unchanged'
);

select * from finish();
rollback;
