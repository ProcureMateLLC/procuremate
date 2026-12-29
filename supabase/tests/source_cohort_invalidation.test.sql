begin;
\ir setup.sql
select no_plan();
create temp table restrict_org as select * from test_make_org('source-restriction');
create temp table unrelated_org as select * from test_make_org('unrelated-source');
-- Other tenants' retained audits must not affect this tenant's exact count.
insert into procurement_cohort.audit(event,organization_id,epoch)
 select 'source_invalidation',org_id,0 from unrelated_org;
create temp table restrict_connection(id uuid);
grant select on restrict_org to authenticated;
grant all on restrict_connection to authenticated;
select test_set_auth_uid((select user_id from restrict_org));
insert into restrict_connection select public.source_connection_create_v1(
 '{"provider":"file","purpose":"purchasing","accountKey":"withdrawal-fixture","consent":{"version":"source-rights-v1"},"ownAnalytics":true,"ownPersonalization":true}');
reset role;
-- An intentionally synthetic pre-existing release tests invalidation only. It
-- does not represent 22 real businesses, eligible source rights or serving approval.
create temp table restrict_release(id uuid);
with r as (insert into procurement_cohort.releases(vertical,quarter,policy_version,epoch,fingerprint,items,
 participant_count,source_revision,expires_at)
 values('other','2026-Q3','procurement-cohort-local-v1',0,'fixture','[]',22,gen_random_uuid(),clock_timestamp()+interval '5 minutes') returning id)
 insert into restrict_release select id from r;
insert into procurement_cohort.participants(release_id,organization_id,consent_revision,lineage_ids)
 select r.id,o.org_id,1,array[gen_random_uuid()] from restrict_release r cross join restrict_org o;
with r as (insert into procurement_cohort.releases(vertical,quarter,policy_version,epoch,fingerprint,items,
 participant_count,source_revision,expires_at)
 values('other','2026-Q2','procurement-cohort-local-v1',0,'unrelated fixture','[]',22,gen_random_uuid(),clock_timestamp()+interval '5 minutes') returning id)
 insert into procurement_cohort.participants(release_id,organization_id,consent_revision,lineage_ids)
 select r.id,o.org_id,1,array[gen_random_uuid()] from r cross join unrelated_org o;
create temp table restrict_epoch as select epoch from procurement_cohort.state;
select test_set_auth_uid((select user_id from restrict_org));
select lives_ok($$select public.source_control_v1((select id from restrict_connection),'pause')$$,'pause remains available');
select lives_ok($$select public.source_control_v1((select id from restrict_connection),'resume')$$,'resume remains available');
reset role;
select is((select epoch from procurement_cohort.state),(select epoch from restrict_epoch),'capture pause does not revoke retained evidence rights');
savepoint before_withdrawal;
select test_set_auth_uid((select user_id from restrict_org));
select lives_ok($$select public.source_control_v1((select id from restrict_connection),'disconnect')$$,'actual source withdrawal commits');
reset role;
select is((select epoch from procurement_cohort.state),(select epoch+1 from restrict_epoch),'withdrawal fences an earlier aggregation epoch');
select ok((select invalidated_at is not null from procurement_cohort.releases where id=(select id from restrict_release)),'actual source withdrawal invalidates its release');
select is((select count(*) from procurement_cohort.participants where organization_id=(select org_id from restrict_org)),0::bigint,'actual source withdrawal removes private contribution lineage');
select is((select count(*) from procurement_cohort.audit where event='source_invalidation' and organization_id=(select org_id from restrict_org)),1::bigint,'withdrawal and invalidation share one audit transaction');
select is((select count(*) from procurement_cohort.participants where organization_id=(select org_id from unrelated_org)),1::bigint,'unrelated organization lineage preserved');
select is((select invalidated_at from procurement_cohort.releases where quarter='2026-Q2'),null::timestamptz,'unrelated frozen release preserved');
select test_set_auth_uid((select user_id from restrict_org));
select public.source_control_v1((select id from restrict_connection),'disconnect');
reset role;
select is((select epoch from procurement_cohort.state),(select epoch+1 from restrict_epoch),'repeated disconnect does not inflate invalidation');
rollback to savepoint before_withdrawal;
select is((select epoch from procurement_cohort.state),(select epoch from restrict_epoch),'crash before commit restores aggregation epoch');
select ok((select own_analytics and status='active' from public.source_connections where id=(select id from restrict_connection)),'crash restores rights with source state');
select is((select count(*) from procurement_cohort.participants where organization_id=(select org_id from restrict_org)),1::bigint,'rollback restores lineage with rights');
select is((select invalidated_at from procurement_cohort.releases where id=(select id from restrict_release)),null::timestamptz,'rollback restores release with source state');

create function pg_temp.refuse_cohort_audit() returns trigger language plpgsql as $$
begin raise exception 'Synthetic invalidation unavailable'; end $$;
create trigger reject_source_invalidation before insert on procurement_cohort.audit
 for each row when (new.event='source_invalidation') execute function pg_temp.refuse_cohort_audit();
select test_set_auth_uid((select user_id from restrict_org));
select throws_ok($$select public.source_control_v1((select id from restrict_connection),'disconnect')$$,
 'P0001','Synthetic invalidation unavailable','source withdrawal cannot acknowledge a failed invalidation');
reset role;
select ok((select own_analytics and status='active' from public.source_connections where id=(select id from restrict_connection)),'failed invalidation leaves the source unchanged');
select is((select epoch from procurement_cohort.state),(select epoch from restrict_epoch),'failed invalidation rolls back the epoch');
drop trigger reject_source_invalidation on procurement_cohort.audit;
update public.source_connections set own_personalization=false where id=(select id from restrict_connection);
select is((select epoch from procurement_cohort.state),(select epoch+1 from restrict_epoch),'purpose restriction also invalidates atomically');
update public.source_connections set own_personalization=false,updated_at=clock_timestamp() where id=(select id from restrict_connection);
select is((select epoch from procurement_cohort.state),(select epoch+1 from restrict_epoch),'unchanged rights and heartbeat do not create invalidations');
update public.source_connections set consent=consent||'{"retentionDays":30}'::jsonb where id=(select id from restrict_connection);
select is((select epoch from procurement_cohort.state),(select epoch+2 from restrict_epoch),'changed source authorization fences earlier provenance');
delete from public.source_connections where id=(select id from restrict_connection);
select is((select epoch from procurement_cohort.state),(select epoch+3 from restrict_epoch),'authorized source deletion also fences earlier builds');
select ok(not has_table_privilege('authenticated','public.source_connections','update,delete'),'operator still cannot mutate source rows directly');
select ok(not has_table_privilege('service_role','public.source_connections','update,delete'),'workers still cannot bypass protected source writes');
select ok(not has_schema_privilege('authenticated','procurement_cohort','usage'),'private aggregate access stays denied');
select ok(not has_function_privilege('service_role','procurement_cohort.source_restricted()','execute'),'worker cannot invoke the private trigger directly');
select is((select count(*) from public.spend_events where organization_id=(select org_id from restrict_org)),0::bigint,'invalidation creates no financial fact');
select * from finish();
rollback;
