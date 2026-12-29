begin;
\ir setup.sql
select no_plan();
create temp table timing_orgs as select 'a' name,* from test_make_org('timing-a') union all
 select 'b',* from test_make_org('timing-b') union all select 'staff',* from test_make_org('timing-staff');
update public.users set organization_id=(select org_id from timing_orgs where name='a'),role='staff'
 where id=(select user_id from timing_orgs where name='staff');
create temp table timing_connection(id uuid);
create temp table timing_rows(name text,id uuid);
create temp table timing_saved(value jsonb);
grant select on timing_orgs,timing_rows to authenticated;
grant all on timing_connection,timing_saved to authenticated;
select ok(not has_function_privilege('anon','public.source_health_v2()','execute'),'anonymous cannot read source timing');
select ok(not has_function_privilege('service_role','public.source_health_v2()','execute'),'worker cannot impersonate health reader');
select ok(not has_table_privilege('authenticated','public.source_intake','update'),'operator cannot forge timing directly');
select ok(not has_table_privilege('service_role','public.source_intake','update'),'worker has no direct timing writer');
select test_set_auth_uid((select user_id from timing_orgs where name='a'));
insert into timing_connection select public.source_connection_create_v1(
 '{"provider":"file","purpose":"purchasing","accountKey":"private@example.test","consent":{"version":"source-rights-v1"},"ownAnalytics":true,"ownPersonalization":false}');
reset role;
with created as (
 insert into public.source_intake(organization_id,connection_id,object_id,revision,effective_at,payload,payload_hash,state,received_at,completed_at)
 select org_id,c.id,v.name,'r1','2020-01-01','{"document":"private source body"}','fixture',v.state,
  clock_timestamp()-interval '5 minutes',case when v.state='complete' then clock_timestamp()-interval '1 minute' end
 from timing_orgs o cross join timing_connection c cross join (values ('pending','pending'),('legacy-review','review'),('legacy-complete','complete')) v(name,state)
 where o.name='a' returning object_id,id
) insert into timing_rows select object_id,id from created;
-- Simulate rows that predate this migration. The migration does no backfill.
update public.source_intake set processing_finished_at=null,review_started_at=null
 where id in (select id from timing_rows where name like 'legacy-%');
select test_set_auth_uid((select user_id from timing_orgs where name='a'));
insert into timing_saved select public.source_health_v2()->0;
select is((select value->>'pending' from timing_saved),'1','pending count remains actual');
select is((select value#>>'{timing,unmeasuredReview}' from timing_saved),'1','old review is explicitly unmeasured');
select is((select value#>'{timing,oldestReviewAt}' from timing_saved),'null'::jsonb,'missing review time is not backfilled');
select is((select value#>'{timing,intakeToReadyMs}' from timing_saved),'null'::jsonb,'historical processing time stays unknown');
select is((select value#>'{timing,reviewToCompleteMs}' from timing_saved),'null'::jsonb,'historical human delay stays unknown');
select ok((select value#>>'{timing,oldestPendingAt}' from timing_saved) is not null,'queue age comes from durable acceptance');
select is(public.source_health_v1()->0,(select value-'timing' from timing_saved),'legacy health payload stays exact');
select ok((select value::text not like '%private@example.test%' and value::text not like '%private source body%' from timing_saved),'health exposes no account key or source body');
reset role;
update public.source_intake set state='processing' where id=(select id from timing_rows where name='pending');
select is((select processing_finished_at from public.source_intake where id=(select id from timing_rows where name='pending')),null::timestamptz,'claim is not a completed processing phase');
savepoint before_ready;
update public.source_intake set state='review' where id=(select id from timing_rows where name='pending');
select ok((select review_started_at is not null and processing_finished_at=review_started_at from public.source_intake where id=(select id from timing_rows where name='pending')),'real review transition records both boundaries');
rollback to savepoint before_ready;
select ok((select review_started_at is null and processing_finished_at is null from public.source_intake where id=(select id from timing_rows where name='pending')),'crash before commit rolls timing back with state');
update public.source_intake set state='review' where id=(select id from timing_rows where name='pending');
create temp table first_timing as select processing_finished_at,review_started_at from public.source_intake where id=(select id from timing_rows where name='pending');
update public.source_intake set state='review' where id=(select id from timing_rows where name='pending');
select is((select review_started_at from public.source_intake where id=(select id from timing_rows where name='pending')),(select review_started_at from first_timing),'same-state replay preserves first review time');
select pg_sleep(0.02);
update public.source_intake set state='complete',completed_at=clock_timestamp() where id=(select id from timing_rows where name='pending');
select test_set_auth_uid((select user_id from timing_orgs where name='a'));
delete from timing_saved;
insert into timing_saved select public.source_health_v2()->0;
select ok((select (value#>>'{timing,intakeToReadyMs}')::numeric>=300000 from timing_saved),'processing interval uses accepted time, not original 2020 transaction date');
select ok((select (value#>>'{timing,reviewToCompleteMs}')::numeric>=20 from timing_saved),'completed review elapsed time is measured separately');
select is((select value->>'pending' from timing_saved),'0','completed object leaves pending work');
select is((select value->>'review' from timing_saved),'1','unmeasured older review remains visible');
reset role;
update public.source_intake set state='complete',completed_at=clock_timestamp() where id=(select id from timing_rows where name='legacy-review');
select test_set_auth_uid((select user_id from timing_orgs where name='a'));
select is(public.source_health_v2()#>'{0,timing,intakeToReadyMs}','null'::jsonb,'completing an old review does not fabricate its preparation duration');
select is(public.source_health_v2()#>'{0,timing,reviewToCompleteMs}','null'::jsonb,'completing an old review does not fabricate human delay');
reset role;
select test_set_auth_uid((select user_id from timing_orgs where name='b'));
select is(public.source_health_v2(),'[]'::jsonb,'tenant cannot inspect another source timings');
reset role;
select test_set_auth_uid((select user_id from timing_orgs where name='staff'));
select throws_ok($$select public.source_health_v2()$$,'42501','forbidden: Source permission required','staff is denied at SQL boundary');
reset role;
update public.users set removed_at=clock_timestamp() where id=(select user_id from timing_orgs where name='a');
select test_set_auth_uid((select user_id from timing_orgs where name='a'));
select throws_ok($$select public.source_health_v2()$$,'42501','forbidden: Source permission required','removed operator is denied with existing JWT');
select throws_ok($$select public.source_health_v1()$$,'42501','forbidden: Source permission required','legacy reader shares current authorization');
select * from finish();
rollback;
