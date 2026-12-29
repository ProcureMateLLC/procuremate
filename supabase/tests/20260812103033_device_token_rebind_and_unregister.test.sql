\i supabase/tests/setup.sql
begin;
select plan(13);

do $$
declare
  v_org_a uuid;
  v_user_a uuid;
  v_org_b uuid;
  v_user_b uuid;
begin
  set local role postgres;
  select org_id, user_id into v_org_a, v_user_a from test_make_org('push_a');
  select org_id, user_id into v_org_b, v_user_b from test_make_org('push_b');
  perform set_config('test.push.org_a', v_org_a::text, true);
  perform set_config('test.push.user_a', v_user_a::text, true);
  perform set_config('test.push.org_b', v_org_b::text, true);
  perform set_config('test.push.user_b', v_user_b::text, true);
end $$;

select function_privs_are(
  'public', 'register_device_token', array['text', 'text'], 'authenticated',
  array['EXECUTE'],
  'authenticated callers can register a device token'
);

select function_privs_are(
  'public', 'unregister_device_token', array['text', 'text'], 'authenticated',
  array['EXECUTE'],
  'authenticated callers can unregister a device token'
);

select function_privs_are(
  'public', 'register_device_token', array['text', 'text'], 'anon',
  array[]::name[],
  'anonymous callers cannot register a device token'
);

select function_privs_are(
  'public', 'unregister_device_token', array['text', 'text'], 'anon',
  array[]::name[],
  'anonymous callers cannot unregister a device token'
);

select throws_ok(
  $$select public.register_device_token('ios', '0123456789abcdef0123456789abcdef')$$,
  '42501',
  'not authenticated',
  'registration rejects an unauthenticated caller'
);

select set_config('request.jwt.claim.sub', current_setting('test.push.user_a'), true);
select set_config(
  'request.jwt.claims',
  json_build_object('sub', current_setting('test.push.user_a'), 'role', 'authenticated')::text,
  true
);
set local role authenticated;
select public.register_device_token('ios', '0123456789abcdef0123456789abcdef');

select is(
  (select organization_id from public.device_tokens
    where platform = 'ios' and token = '0123456789abcdef0123456789abcdef'),
  current_setting('test.push.org_a')::uuid,
  'registration derives the organization from the authenticated session'
);

select set_config('request.jwt.claim.sub', current_setting('test.push.user_b'), true);
select set_config(
  'request.jwt.claims',
  json_build_object('sub', current_setting('test.push.user_b'), 'role', 'authenticated')::text,
  true
);
select public.register_device_token('ios', '0123456789abcdef0123456789abcdef');

select is(
  (select count(*)::integer from public.device_tokens
    where platform = 'ios' and token = '0123456789abcdef0123456789abcdef'),
  1,
  're-registering a shared device leaves exactly one tenant binding'
);

select results_eq(
  $$select organization_id, user_id from public.device_tokens
      where platform = 'ios' and token = '0123456789abcdef0123456789abcdef'$$,
  format(
    $$values (%L::uuid, %L::uuid)$$,
    current_setting('test.push.org_b'),
    current_setting('test.push.user_b')
  ),
  'the latest authenticated user owns the rebound device token'
);

select set_config('request.jwt.claim.sub', current_setting('test.push.user_a'), true);
select set_config(
  'request.jwt.claims',
  json_build_object('sub', current_setting('test.push.user_a'), 'role', 'authenticated')::text,
  true
);
select is(
  auth.uid(),
  current_setting('test.push.user_a')::uuid,
  'the unauthorized unregister check runs as the first user'
);
select public.unregister_device_token('ios', '0123456789abcdef0123456789abcdef');
set local role postgres;

select is(
  (select count(*)::integer from public.device_tokens
    where platform = 'ios' and token = '0123456789abcdef0123456789abcdef'),
  1,
  'one authenticated user cannot unregister another user device'
);

select set_config('request.jwt.claim.sub', current_setting('test.push.user_b'), true);
select set_config(
  'request.jwt.claims',
  json_build_object('sub', current_setting('test.push.user_b'), 'role', 'authenticated')::text,
  true
);
set local role authenticated;
select is(
  auth.uid(),
  current_setting('test.push.user_b')::uuid,
  'the authorized unregister check runs as the token owner'
);
select public.unregister_device_token('ios', '0123456789abcdef0123456789abcdef');
set local role postgres;

select is(
  (select count(*)::integer from public.device_tokens
    where platform = 'ios' and token = '0123456789abcdef0123456789abcdef'),
  0,
  'the owning user can unregister the device before sign-out'
);

select throws_ok(
  $$select public.register_device_token('ios', 'short')$$,
  '22023',
  'invalid token',
  'registration rejects malformed provider tokens'
);

select * from finish();
rollback;
