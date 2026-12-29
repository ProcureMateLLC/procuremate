\i supabase/tests/setup.sql
begin;
select plan(3);

-- Two orgs, each with an owner. Owner role is seeded with 'inventory.create',
-- so both users' roles genuinely grant the capability — the only thing that
-- should differ is WHO is asking. Capture both ids in txn-local GUCs before
-- switching auth (RLS would otherwise hide the foreign user's id from us).
do $$
declare v_org_a uuid; v_user_a uuid; v_org_b uuid; v_user_b uuid;
begin
  set local role postgres;
  select org_id, user_id into v_org_a, v_user_a from test_make_org('rhc_self_a');
  select org_id, user_id into v_org_b, v_user_b from test_make_org('rhc_self_b');
  perform set_config('test.self_uid', v_user_a::text, true);
  perform set_config('test.foreign_uid', v_user_b::text, true);
  -- Authenticate as user A.
  perform test_set_auth_uid(v_user_a);
end $$;

-- Self: the caller can still read their OWN capability (internal callers all
-- pass auth.uid(), so this is the behaviour the app depends on).
select is(
  role_has_capability(current_setting('test.self_uid')::uuid, 'inventory.create'),
  true,
  'role_has_capability returns true for the caller''s own user'
);

-- Foreign: probing a DIFFERENT user returns false even though that user's role
-- grants the capability — no cross-user role-tier disclosure.
select is(
  role_has_capability(current_setting('test.foreign_uid')::uuid, 'inventory.create'),
  false,
  'role_has_capability returns false when probing another user'
);

-- The 0035 null-safety contract still holds on the (now-blocked) foreign path.
select isnt(
  role_has_capability(current_setting('test.foreign_uid')::uuid, 'inventory.create'),
  null,
  'role_has_capability never returns NULL for a foreign user'
);

select * from finish();
rollback;
