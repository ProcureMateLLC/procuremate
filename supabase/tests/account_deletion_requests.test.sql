-- No account deletion: all fixtures and request changes roll back in this
-- disposable database. Exercise real grants, RLS and the security-definer RPC.
\i supabase/tests/setup.sql
begin;
select no_plan();

do $$
declare a uuid; b uuid;
begin
  select user_id into a from test_make_org('deletion_a');
  select user_id into b from test_make_org('deletion_b');
  perform set_config('test.deletion_a', a::text, true);
  perform set_config('test.deletion_b', b::text, true);
  perform set_config('test.user_count', (select count(*)::text from auth.users), true);
end $$;

select ok((select relrowsecurity from pg_class where oid = 'public.account_deletion_requests'::regclass), 'request table has RLS');
select ok(not has_table_privilege('anon', 'public.account_deletion_requests', 'SELECT'), 'anonymous users cannot read requests');
select ok(not has_function_privilege('anon', 'public.manage_own_account_deletion(text,text)', 'EXECUTE'), 'anonymous callers cannot execute requests');
select is((select pronargs::int from pg_proc where oid = 'public.manage_own_account_deletion(text,text)'::regprocedure), 2, 'RPC has action and confirmation only, no target user');

select test_set_auth_uid(current_setting('test.deletion_a')::uuid);
select is((public.manage_own_account_deletion('cancel')->>'status'), 'none', 'cancel before requesting is harmless');
select throws_ok($$select public.manage_own_account_deletion('request', '')$$, 'P0001', 'invalid: confirm that you want to delete your own account', 'exact confirmation is mandatory');
select throws_ok($$select public.manage_own_account_deletion('request', 'delete my account')$$, 'P0001', 'invalid: confirm that you want to delete your own account', 'confirmation is case sensitive');
select throws_ok($$select public.manage_own_account_deletion(null, 'DELETE MY ACCOUNT')$$, 'P0001', 'invalid: choose request or cancel', 'null action rejected');
select throws_ok($$select public.manage_own_account_deletion('delete', 'DELETE MY ACCOUNT')$$, 'P0001', 'invalid: choose request or cancel', 'no deletion action exists');
select is((public.manage_own_account_deletion('request', 'DELETE MY ACCOUNT')->>'status'), 'pending', 'confirmed self-request is recorded');
select is((select user_id::text from public.account_deletion_requests), current_setting('test.deletion_a'), 'request belongs to caller');
select throws_ok($$insert into public.account_deletion_requests(user_id) values (current_setting('test.deletion_b')::uuid)$$, '42501', null, 'direct insertion cannot target another user');
select throws_ok($$update public.account_deletion_requests set status = 'processing'$$, '42501', null, 'users cannot directly advance processing');
select throws_ok($$delete from public.account_deletion_requests$$, '42501', null, 'users cannot delete request records directly');

set local role postgres;
update public.account_deletion_requests set requested_at = '2020-01-01T00:00:00Z' where user_id = current_setting('test.deletion_a')::uuid;
select test_set_auth_uid(current_setting('test.deletion_a')::uuid);
select is((public.manage_own_account_deletion('request', 'DELETE MY ACCOUNT')->>'requestedAt')::timestamptz, '2020-01-01T00:00:00Z'::timestamptz, 'retries preserve original request time');
select is((select count(*)::int from public.account_deletion_requests), 1, 'retries never duplicate a request');

set local role postgres;
select test_set_auth_uid(current_setting('test.deletion_b')::uuid);
select is((select count(*)::int from public.account_deletion_requests), 0, 'another tenant cannot read the request');
select is((public.manage_own_account_deletion('cancel')->>'status'), 'none', 'another tenant cannot cancel the request');
select is((public.manage_own_account_deletion('request', 'DELETE MY ACCOUNT')->>'status'), 'pending', 'second user can request their own account');
select is((select user_id::text from public.account_deletion_requests), current_setting('test.deletion_b'), 'second user sees only their request');

set local role postgres;
select test_set_auth_uid(current_setting('test.deletion_a')::uuid);
select is((public.manage_own_account_deletion('cancel')->>'status'), 'cancelled', 'caller can cancel pending request');
select is((public.manage_own_account_deletion('cancel')->>'status'), 'cancelled', 'repeated cancellation is harmless');
select is((public.manage_own_account_deletion('request', 'DELETE MY ACCOUNT')->>'status'), 'pending', 'cancelled request can restart');
select ok((select requested_at > '2020-01-01'::timestamptz from public.account_deletion_requests), 'restarted request gets a fresh time');

set local role postgres;
update public.account_deletion_requests set status = 'processing' where user_id = current_setting('test.deletion_a')::uuid;
select test_set_auth_uid(current_setting('test.deletion_a')::uuid);
select throws_ok($$select public.manage_own_account_deletion('cancel')$$, 'P0001', 'conflict: deletion is already being processed', 'processing request cannot be cancelled');
select throws_ok($$select public.manage_own_account_deletion('request', 'DELETE MY ACCOUNT')$$, 'P0001', 'conflict: deletion is already being processed', 'processing request cannot be restarted');

set local role postgres;
select test_set_auth_uid(gen_random_uuid());
select throws_ok($$select public.manage_own_account_deletion('request', 'DELETE MY ACCOUNT')$$, 'P0001', 'forbidden: sign in to manage your account', 'nonexistent identity cannot request');
set local role postgres;
select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claims', '{}', true);
set local role authenticated;
select throws_ok($$select public.manage_own_account_deletion('request', 'DELETE MY ACCOUNT')$$, 'P0001', 'forbidden: sign in to manage your account', 'missing identity cannot request');

set local role postgres;
select is((select count(*)::int from auth.users), current_setting('test.user_count')::int, 'all user accounts remain present');
select is((select status from public.account_deletion_requests where user_id = current_setting('test.deletion_b')::uuid), 'pending', 'first user operations never changed second user request');
select * from finish();
rollback;
