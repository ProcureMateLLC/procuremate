-- Transactional fixtures only. Never run this suite against production.
\i supabase/tests/setup.sql
begin;
select no_plan();
do $$ declare u uuid; begin
  select user_id into u from test_make_org('deletion_fulfilment');
  perform set_config('test.deletion_user', u::text, true);
  perform set_config('test.deletion_case', gen_random_uuid()::text, true);
  perform set_config('test.deletion_count', (select count(*)::text from auth.users), true);
end $$;

select ok((select relrowsecurity from pg_class where oid = 'public.account_deletion_cases'::regclass), 'case ledger has RLS');
select ok(not has_table_privilege('authenticated', 'public.account_deletion_cases', 'SELECT'), 'users cannot read operator cases');
select ok(not has_table_privilege('service_role', 'public.account_deletion_cases', 'UPDATE'), 'operators must use the guarded transition');
select ok(not has_function_privilege('anon', 'public.claim_account_deletion(uuid,uuid,timestamptz,text,text,timestamptz)', 'EXECUTE'), 'anonymous callers cannot claim');
select ok(not has_function_privilege('authenticated', 'public.record_account_deletion_step(uuid,text,text,text)', 'EXECUTE'), 'users cannot advance cases');

set local role service_role;
select throws_ok($$select public.claim_account_deletion(current_setting('test.deletion_case')::uuid, current_setting('test.deletion_user')::uuid, now(), repeat('a',64), 'founder', now()+interval '90 days')$$, 'P0001', 'conflict: an exact pending request is required', 'no request cannot authorize processing');
set local role postgres;
select test_set_auth_uid(current_setting('test.deletion_user')::uuid);
select public.manage_own_account_deletion('request', 'DELETE MY ACCOUNT');
select public.manage_own_account_deletion('cancel');
set local role postgres;
select set_config('test.requested_at', (select requested_at::text from public.account_deletion_requests where user_id=current_setting('test.deletion_user')::uuid), true);
set local role service_role;
select throws_ok($$select public.claim_account_deletion(current_setting('test.deletion_case')::uuid, current_setting('test.deletion_user')::uuid, current_setting('test.requested_at')::timestamptz, repeat('a',64), 'founder', now()+interval '90 days')$$, 'P0001', 'conflict: an exact pending request is required', 'cancelled requests cannot be claimed');
set local role postgres;
select test_set_auth_uid(current_setting('test.deletion_user')::uuid);
select public.manage_own_account_deletion('request', 'DELETE MY ACCOUNT');
set local role postgres;
select set_config('test.requested_at', (select requested_at::text from public.account_deletion_requests where user_id=current_setting('test.deletion_user')::uuid), true);
set local role service_role;
select throws_ok($$select public.claim_account_deletion(current_setting('test.deletion_case')::uuid, current_setting('test.deletion_user')::uuid, '2000-01-01', repeat('a',64), 'founder', now()+interval '90 days')$$, 'P0001', 'conflict: an exact pending request is required', 'a stale request timestamp cannot claim a newer request');
select is((public.claim_account_deletion(current_setting('test.deletion_case')::uuid, current_setting('test.deletion_user')::uuid, current_setting('test.requested_at')::timestamptz, repeat('a',64), 'founder', now()+interval '90 days')->>'completed_steps')::int, 0, 'exact pending request is claimed without erasing anything');
select is((public.claim_account_deletion(current_setting('test.deletion_case')::uuid, current_setting('test.deletion_user')::uuid, current_setting('test.requested_at')::timestamptz, repeat('a',64), 'founder', now()+interval '90 days')->>'completed_steps')::int, 0, 'lost claim response is safe to retry');
select throws_ok($$select public.claim_account_deletion(current_setting('test.deletion_case')::uuid, current_setting('test.deletion_user')::uuid, current_setting('test.requested_at')::timestamptz, repeat('b',64), 'founder', now()+interval '90 days')$$, 'P0001', 'conflict: case identity or approved manifest changed', 'case cannot be rebound to a different manifest');
select throws_ok($$select public.record_account_deletion_step(current_setting('test.deletion_case')::uuid, 'auth_erasure', 'proof/1', 'founder')$$, 'P0001', 'conflict: complete the preceding steps first', 'cannot skip prerequisites');
select is((public.record_account_deletion_step(current_setting('test.deletion_case')::uuid, 'ownership_billing', 'proof/ownership', 'founder')->>'completed_steps')::int, 1, 'first reviewed step is recorded');
select is((public.record_account_deletion_step(current_setting('test.deletion_case')::uuid, 'ownership_billing', 'proof/ownership', 'founder')->>'completed_steps')::int, 1, 'step retry does not advance twice');
select throws_ok($$select public.record_account_deletion_step(current_setting('test.deletion_case')::uuid, 'ownership_billing', 'proof/different', 'founder')$$, 'P0001', 'conflict: recorded evidence cannot be replaced', 'recorded proof is immutable');
select public.record_account_deletion_step(current_setting('test.deletion_case')::uuid, 'provider_revocation', 'proof/providers', 'founder');
select public.record_account_deletion_step(current_setting('test.deletion_case')::uuid, 'personal_files', 'proof/files', 'founder');
select public.record_account_deletion_step(current_setting('test.deletion_case')::uuid, 'personal_fields', 'proof/fields', 'founder');
select throws_ok($$select public.record_account_deletion_step(current_setting('test.deletion_case')::uuid, 'auth_erasure', 'proof/auth', 'founder')$$, 'P0001', 'conflict: the Auth identity still exists', 'an evidence reference alone cannot claim Auth removal');
set local role postgres;
select test_set_auth_uid(current_setting('test.deletion_user')::uuid);
select throws_ok($$select public.manage_own_account_deletion('cancel')$$, 'P0001', 'conflict: deletion is already being processed', 'claim prevents a concurrent late cancellation');
set local role postgres;
select is((select count(*)::int from auth.users), current_setting('test.deletion_count')::int, 'claim and all checkpoints preserve accounts');

-- Simulate only the disposable fixture's removal; rolled back below.
delete from auth.users where id=current_setting('test.deletion_user')::uuid;
select is((select count(*)::int from public.account_deletion_requests where user_id=current_setting('test.deletion_user')::uuid), 0, 'request cascades away');
set local role service_role;
select is((select count(*)::int from public.account_deletion_cases where id=current_setting('test.deletion_case')::uuid), 1, 'case survives Auth and request removal');
select is((public.record_account_deletion_step(current_setting('test.deletion_case')::uuid, 'auth_erasure', 'proof/auth', 'founder')->>'completed_steps')::int, 5, 'partial erasure can resume from durable case');
select throws_ok($$select public.record_account_deletion_step(current_setting('test.deletion_case')::uuid, 'completion_notice', 'proof/notice', 'founder')$$, 'P0001', 'conflict: complete the preceding steps first', 'notice is blocked until verification');
select public.record_account_deletion_step(current_setting('test.deletion_case')::uuid, 'verification', 'proof/verification', 'founder');
select is((public.record_account_deletion_step(current_setting('test.deletion_case')::uuid, 'completion_notice', 'proof/notice', 'founder')->>'status'), 'completed', 'completion follows verified erasure and notice');
select is((public.record_account_deletion_step(current_setting('test.deletion_case')::uuid, 'completion_notice', 'proof/notice', 'founder')->>'status'), 'completed', 'completion retry remains complete');
set local role postgres;
select * from finish();
rollback;
