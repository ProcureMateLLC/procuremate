begin;
\i supabase/tests/setup.sql
select no_plan();

-- This legacy suite isolates the aggregate validator with explicit source doubles.
-- Positive real source/Auth/RLS integration is cohort-source.test.ts; ordinary
-- service callers cannot use this transaction-local test wrapper in production.
create function pg_temp.publish_fixture(p_expected_epoch text,p_release jsonb) returns jsonb
language sql security definer set search_path='' as $$
 select procurement_cohort.publish_procurement_cohort_v1(p_expected_epoch,p_release)
$$;
select ok(not has_function_privilege('service_role','procurement_cohort.publish_procurement_cohort_v1(text,jsonb)','execute'),'worker cannot bypass the real source boundary');

create temp table cohort_fixture(n int,org_id uuid,user_id uuid);
do $$declare i int; r record; begin
 for i in 1..23 loop
  select * into r from test_make_org('cohort-'||i);
  insert into cohort_fixture values(i,r.org_id,r.user_id);
  if i>1 and i<23 then
   insert into public.procurement_cohort_opt_ins values(r.org_id,1,true,'procurement-cohort-local-v1',r.user_id,clock_timestamp());
  end if;
 end loop;
end $$;
-- Audit history survives other tenants and completed concurrency fixtures.
insert into procurement_cohort.audit(event,organization_id,epoch)
 select event,org_id,0 from cohort_fixture cross join
 (values('withdraw'),('source_invalidation')) events(event) where n=23;
grant select on cohort_fixture to authenticated,service_role;
create function pg_temp.payload() returns jsonb language sql as $$
 select jsonb_build_object('policyVersion','procurement-cohort-local-v1','quarter','2026-Q3',
 'sourceRevision','20000000-0000-4000-8000-000000000001','segments',jsonb_build_array(jsonb_build_object(
 'vertical','other','expiresAt',clock_timestamp()+interval '4 minutes',
 'items',jsonb_build_array(jsonb_build_object('productIds',jsonb_build_array('20000000-0000-4000-8000-000000000002'),'reason','eligible_industry_procurement')),
 'participants',(select jsonb_agg(jsonb_build_object('organizationId',f.org_id,'consentRevision',c.revision,
 'lineageIds',jsonb_build_array('20000000-0000-4000-8000-000000000003')) order by f.org_id)
 from cohort_fixture f join public.procurement_cohort_opt_ins c on c.organization_id=f.org_id where f.n<=22)
 )))
$$;
select ok(not has_schema_privilege('authenticated','procurement_cohort','USAGE'),'private schema unavailable to browser');
select ok(not has_schema_privilege('anon','procurement_cohort','USAGE'),'anonymous has no private schema');
select ok(not has_table_privilege('authenticated','public.procurement_cohort_opt_ins','INSERT'),'no direct consent insert');
select ok(not has_table_privilege('authenticated','public.procurement_cohort_opt_ins','UPDATE'),'no direct consent update');
select ok(not has_function_privilege('authenticated','public.publish_procurement_cohort_v1(text,jsonb)','EXECUTE'),'browser cannot publish');
select ok(not has_function_privilege('authenticated','public.read_procurement_cohort_v1(uuid,uuid)','EXECUTE'),'browser cannot read cross-tenant aggregate');
select ok(not has_function_privilege('anon','public.mutate_procurement_cohort_consent_v1(jsonb)','EXECUTE'),'anonymous cannot opt in');
select ok(not has_function_privilege('service_role','public.mutate_procurement_cohort_consent_v1(jsonb)','EXECUTE'),'privileged workers cannot invent owner consent');
select ok(not has_function_privilege('authenticated','public.invalidate_procurement_cohort_v1(uuid)','EXECUTE'),'browser cannot forge source changes');

select test_set_auth_uid((select user_id from cohort_fixture where n=1));
select is((select count(*) from public.procurement_cohort_opt_ins),0::bigint,'unconfigured own consent defaults off and other tenants are invisible');
select throws_ok($$select public.mutate_procurement_cohort_consent_v1('{"action":"opt_in","expectedRevision":0,"policyVersion":"procurement-cohort-local-v1","consent":false}')$$,'22023','Explicit current policy consent required','explicit opt-in required');
select throws_ok($$select public.mutate_procurement_cohort_consent_v1('{"action":"withdraw","organizationId":"20000000-0000-4000-8000-000000000099"}')$$,'22023','Explicit current policy consent required','direct callers cannot supply a tenant');
select is(public.mutate_procurement_cohort_consent_v1('{"action":"opt_in","expectedRevision":0,"policyVersion":"procurement-cohort-local-v1","consent":true}')->>'optedIn','true','owner opts in');
select is(public.mutate_procurement_cohort_consent_v1('{"action":"opt_in","expectedRevision":0,"policyVersion":"procurement-cohort-local-v1","consent":true}')->>'revision','1','lost acknowledgment replay preserves revision');
select is((select count(*) from public.procurement_cohort_opt_ins),1::bigint,'owner sees only own consent');
select throws_ok($$select * from procurement_cohort.participants$$,'42501','permission denied for schema procurement_cohort','browser cannot read raw private lineage');
reset role;
update public.users set role='manager' where id=(select user_id from cohort_fixture where n=1);
select test_set_auth_uid((select user_id from cohort_fixture where n=1));
select is((select count(*) from public.procurement_cohort_opt_ins),0::bigint,'manager cannot read owner consent');
select throws_ok($$select public.mutate_procurement_cohort_consent_v1('{"action":"withdraw"}')$$,'42501','Only the organization owner may change this consent','manager cannot change consent');
reset role;
update public.users set role='owner' where id=(select user_id from cohort_fixture where n=1);

-- The supplied payload and rights are synthetic service-port fixtures, not privacy approval.
create temp table cohort_saved(payload jsonb,epoch text,rid uuid);
insert into cohort_saved select pg_temp.payload(),public.procurement_cohort_epoch_v1(),null;
grant select,update on cohort_saved to service_role;
set local role service_role;
select lives_ok($$update cohort_saved set rid=(pg_temp.publish_fixture(epoch,payload)->'releaseIds'->>0)::uuid$$,'privileged bounded aggregate persists');
select ok(public.read_procurement_cohort_v1((select rid from cohort_saved),(select org_id from cohort_fixture where n=23)) is not null,'privileged same-vertical read passes live checks');
select ok(not(public.read_procurement_cohort_v1((select rid from cohort_saved),(select org_id from cohort_fixture where n=23)) ? 'participants'),'minimal output omits private participants');
select lives_ok($$select pg_temp.publish_fixture(epoch,payload) from cohort_saved$$,'identical release replay refreshes only same snapshot');
select throws_ok($$select pg_temp.publish_fixture(epoch,jsonb_set(payload,'{segments,0,items,0,productIds,0}','"20000000-0000-4000-8000-000000000099"')) from cohort_saved$$,'PT409','Frozen quarter cannot be replaced','no arbitrary quarter differencing releases');
select throws_ok($$select pg_temp.publish_fixture('999',payload) from cohort_saved$$,'PT409','Cohort authorization changed','stale consent epoch refuses publish');
select throws_ok($$select pg_temp.publish_fixture(epoch,jsonb_set(payload,'{quarter}','"2026-09"')) from cohort_saved$$,'22023','Fixed quarter required','client-selected intervals rejected');
select throws_ok($$select pg_temp.publish_fixture(epoch,jsonb_set(payload,'{segments,0,items,0,price}','"secret"')) from cohort_saved$$,'22023','Private fields forbidden in cohort output','output cannot contain negotiated price');
reset role;
select is((select count(*) from procurement_cohort.releases),1::bigint,'retries preserve one frozen release');
select is((select count(*) from procurement_cohort.participants),22::bigint,'private lineage retained only for actual participating fixtures');
update procurement_cohort.releases set expires_at=clock_timestamp()-interval '1 second';
set local role service_role;
select is(public.read_procurement_cohort_v1((select rid from cohort_saved),(select org_id from cohort_fixture where n=23)),null::jsonb,'expired source authority cannot serve a cached release');
reset role;
update procurement_cohort.releases set expires_at=clock_timestamp()+interval '4 minutes';
update public.organizations set vertical='hardware' where id=(select org_id from cohort_fixture where n=2);
set local role service_role;
select is(public.read_procurement_cohort_v1((select rid from cohort_saved),(select org_id from cohort_fixture where n=23)),null::jsonb,'changed participant segment invalidates a cached release');
reset role;
update public.organizations set vertical='other' where id=(select org_id from cohort_fixture where n=2);
select test_set_auth_uid((select user_id from cohort_fixture where n=23));
select is(public.mutate_procurement_cohort_consent_v1('{"action":"opt_in","expectedRevision":0,"policyVersion":"procurement-cohort-local-v1","consent":true}')->>'optedIn','true','new organization can opt in for later quarters');
reset role;
set local role service_role;
select ok(public.read_procurement_cohort_v1((select rid from cohort_saved),(select org_id from cohort_fixture where n=23)) is not null,'new consent does not change or invalidate an existing frozen cohort');
update cohort_saved set epoch=public.procurement_cohort_epoch_v1();
select lives_ok($$select pg_temp.publish_fixture(epoch,payload) from cohort_saved$$,'unchanged frozen cohort can refresh after unrelated opt-in');
reset role;

select test_set_auth_uid((select user_id from cohort_fixture where n=1));
select is(public.mutate_procurement_cohort_consent_v1('{"action":"withdraw"}')->>'optedIn','false','withdrawal removes permission');
select is(public.mutate_procurement_cohort_consent_v1('{"action":"withdraw"}')->>'revision','2','withdrawal retries are idempotent');
select throws_ok($$select public.mutate_procurement_cohort_consent_v1('{"action":"opt_in","expectedRevision":0,"policyVersion":"procurement-cohort-local-v1","consent":true}')$$,'PT409','Consent changed; reload','stale opt-in cannot undo withdrawal');
select is((select opted_in from public.procurement_cohort_opt_ins where organization_id=(select org_id from cohort_fixture where n=1)),false,'stale conflict leaves permission withdrawn');
select is((select revision from public.procurement_cohort_opt_ins where organization_id=(select org_id from cohort_fixture where n=1)),2,'stale conflict creates no consent revision');
reset role;
select is((select count(*) from procurement_cohort.participants where organization_id=(select org_id from cohort_fixture where n=1)),0::bigint,'withdrawn private contribution removed');
set local role service_role;
select is(public.read_procurement_cohort_v1((select rid from cohort_saved),(select org_id from cohort_fixture where n=23)),null::jsonb,'withdrawal invalidates old served snapshot immediately');
select throws_ok($$select pg_temp.publish_fixture(public.procurement_cohort_epoch_v1(),payload) from cohort_saved$$,'42501','Live organization consent required','rebuild cannot reuse withdrawn organization');
select lives_ok($$select public.invalidate_procurement_cohort_v1((select org_id from cohort_fixture where n=2))$$,'P14 source invalidation consumer succeeds');
reset role;
select is((select count(*) from procurement_cohort.participants where organization_id=(select org_id from cohort_fixture where n=2)),0::bigint,'restricted-source private contribution removed');
select is((select count(*) from procurement_cohort.audit where event='withdraw' and organization_id=(select org_id from cohort_fixture where n=1)),1::bigint,'one withdrawal audit despite retries');
select is((select count(*) from procurement_cohort.audit where event='source_invalidation' and organization_id=(select org_id from cohort_fixture where n=2)),1::bigint,'source invalidation audited without payload');
select is((select count(*) from public.spend_events),0::bigint,'cohort never writes spend');
select * from finish();
rollback;
