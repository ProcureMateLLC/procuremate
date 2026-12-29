begin;
\ir setup.sql
select no_plan();
select has_function('public','source_health_v3',array[]::text[],'versioned capture health exists');
create temp table poll_orgs as select 'a' name,* from test_make_org('poll-a') union all
 select 'b',* from test_make_org('poll-b') union all select 'staff',* from test_make_org('poll-staff');
update public.users set organization_id=(select org_id from poll_orgs where name='a'),role='staff'
 where id=(select user_id from poll_orgs where name='staff');
create temp table poll_connection(id uuid);
grant select on poll_orgs to authenticated;
grant all on poll_connection to authenticated;
select ok(not has_function_privilege('anon','public.source_health_v3()','execute'),'anonymous cannot read capture schedule');
select ok(not has_function_privilege('service_role','public.source_health_v3()','execute'),'worker cannot impersonate a health reader');
select test_set_auth_uid((select user_id from poll_orgs where name='a'));
insert into poll_connection select public.source_connection_create_v1(
 '{"provider":"file","purpose":"purchasing","accountKey":"private-health@example.test","consent":{"version":"source-rights-v1"},"ownAnalytics":true,"ownPersonalization":false}');
select is(public.source_health_v3()#>'{0,poll}','null'::jsonb,'manual file source is not a stale polling connection');
select ok(not (public.source_health_v2()->0 ? 'poll'),'v2 wire unchanged');
select ok(not (public.source_health_v1()->0 ?| array['poll','timing']),'v1 wire unchanged');
reset role;
-- Synthetic connection snapshots only. No real provider credential, account or
-- request; actual health authorization, persisted schedule and read are exercised.
update public.source_connections set provider='gmail',last_success_at=clock_timestamp()-interval '1 hour',
 source_effective_at='2020-01-01',next_poll_at=clock_timestamp()-interval '45 minutes'
 where id=(select id from poll_connection);
select test_set_auth_uid((select user_id from poll_orgs where name='a'));
select is(public.source_health_v3()#>>'{0,poll,version}','source-health-poll-v1','poll metadata explicitly versioned');
select ok((public.source_health_v3()#>>'{0,poll,nextAttemptAt}')::timestamptz<clock_timestamp(),'missed actual poll deadline exposed');
select is(public.source_health_v3()#>'{0,poll,retryStopped}','false'::jsonb,'overdue is not exhausted');
select is((public.source_health_v3()->0)-'poll'-'timing',(public.source_health_v2()->0)-'timing','existing fields preserve exact values');
select ok((public.source_health_v3()->0)::text not like '%private-health@example.test%','private account key never exposed');
select ok(not (public.source_health_v3()->0 ?| array['lease_token','consent','account_key','operator_id']),'no credential or authorization fields in result');
reset role;
update public.source_connections set poll_attempts=5,lease_token=gen_random_uuid(),lease_until=clock_timestamp()+interval '2 minutes'
 where id=(select id from poll_connection);
select test_set_auth_uid((select user_id from poll_orgs where name='a'));
select is(public.source_health_v3()#>'{0,poll,retryStopped}','false'::jsonb,'live fifth attempt is not prematurely stopped');
select ok((public.source_health_v3()#>>'{0,poll,leaseUntil}')::timestamptz>clock_timestamp(),'live lease deadline is visible without its token');
reset role;
update public.source_connections set lease_until=clock_timestamp()-interval '1 second'
 where id=(select id from poll_connection);
select test_set_auth_uid((select user_id from poll_orgs where name='a'));
select is(public.source_health_v3()#>'{0,poll,retryStopped}','true'::jsonb,'crashed last attempt is visibly stopped even without a recorded provider error');
reset role;
update public.source_connections set poll_attempts=0,lease_token=null,lease_until=null,next_poll_at=clock_timestamp()+interval '15 minutes'
 where id=(select id from poll_connection);
-- Ciphertext lifecycle fixture only; the real OAuth/encryption browser and
-- source integration suites verify credential creation. This health test never reads it.
insert into public.source_credentials(connection_id,envelope)
 select id,jsonb_build_object('version','source-aes256gcm-v1','keyId','test','iv',repeat('A',16),
  'tag',repeat('A',22)||'==','ciphertext','e30=') from poll_connection;
select test_set_auth_uid((select user_id from poll_orgs where name='a'));
select is(public.source_health_v3()#>'{0,poll,retryStopped}','false'::jsonb,'recovered polling is not marked stopped');
select ok((public.source_health_v3()#>>'{0,poll,nextAttemptAt}')::timestamptz>clock_timestamp(),'future capture retains its real deadline');
select lives_ok($$select public.source_control_v1((select id from poll_connection),'pause')$$,'actual protected pause accepted');
select is(public.source_health_v3()#>>'{0,status}','paused','paused is not silently connected');
select lives_ok($$select public.source_control_v1((select id from poll_connection),'disconnect')$$,'actual protected disconnect accepted');
select is(public.source_health_v3()#>>'{0,status}','revocation_pending','disconnecting remains distinct while revocation is pending');
reset role;
select test_set_auth_uid((select user_id from poll_orgs where name='b'));
select is(public.source_health_v3(),'[]'::jsonb,'other tenant cannot inspect schedule or pending work');
reset role;
select test_set_auth_uid((select user_id from poll_orgs where name='staff'));
select throws_ok($$select public.source_health_v3()$$,'42501','forbidden: Source permission required','staff denied by actual SQL');
reset role;
update public.users set removed_at=clock_timestamp() where id=(select user_id from poll_orgs where name='a');
select test_set_auth_uid((select user_id from poll_orgs where name='a'));
select throws_ok($$select public.source_health_v3()$$,'42501','forbidden: Source permission required','removed operator denied with existing JWT');
select * from finish();
rollback;
