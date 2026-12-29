begin;
\ir setup.sql
select no_plan();
create temp table prospective_fixture as select 'reviewer' name,* from test_make_org('prospective-reviewer')
 union all select 'owner',* from test_make_org('prospective-owner');
grant select on prospective_fixture to authenticated,service_role;
insert into procurement_cohort.reviewers(user_id,provisioned_by,authorization_reference,expires_at)
 select user_id,'Synthetic local administrator','Synthetic fixture only; no production right',clock_timestamp()+interval '1 day'
 from prospective_fixture where name='reviewer';
select ok(not has_schema_privilege('authenticated','procurement_cohort','usage'),'private source registry has no client schema access');
select ok(not has_table_privilege('authenticated','procurement_cohort.reviewers','insert'),'owner cannot self-provision reviewer');
select ok(not has_table_privilege('service_role','procurement_cohort.reviewers','insert'),'worker cannot provision reviewer');
select ok(not has_table_privilege('service_role','procurement_cohort.file_authorizations','insert'),'worker cannot issue source receipt');
select ok(not has_table_privilege('service_role','procurement_cohort.source_snapshots','insert'),'worker cannot fabricate source snapshot');
select ok(not has_function_privilege('service_role','public.review_procurement_cohort_source_v1(jsonb)','execute'),'review endpoint is human-only');
select ok(not has_function_privilege('authenticated','public.read_procurement_cohort_source_v1(text)','execute'),'client cannot read peer source facts');
select ok(not has_function_privilege('service_role','procurement_cohort.publish_procurement_cohort_v1(text,jsonb)','execute'),'worker cannot bypass source-aware publication');
select ok(not has_function_privilege('service_role','public.retain_purchase_file_v2(jsonb,uuid)','execute'),'worker cannot impersonate uploader');
select ok(not has_function_privilege('authenticated','public.import_purchase_record_v1(jsonb)','execute'),'raw financial import remains denied');
select ok(not has_function_privilege('service_role','public.import_purchase_record_v1(jsonb)','execute'),'worker financial import remains denied');
create function pg_temp.review() returns jsonb language sql as $$
 select jsonb_build_object('action','verify_business','organizationId',org_id,'identityDigest',repeat('a',64),
  'reference','Synthetic independent business verification','expiresAt',clock_timestamp()+interval '1 hour')
 from prospective_fixture where name='owner'
$$;
select test_set_auth_uid((select user_id from prospective_fixture where name='owner'));
select throws_ok($$select public.review_procurement_cohort_source_v1(pg_temp.review())$$,'42501','forbidden: Independent provisioned human reviewer required','ordinary owner cannot certify own source');
reset role;
select test_set_auth_uid((select user_id from prospective_fixture where name='reviewer'));
select lives_ok($$select public.review_procurement_cohort_source_v1(pg_temp.review())$$,'provisioned independent synthetic reviewer verifies grouping');
select throws_ok($$select public.review_procurement_cohort_source_v1(pg_temp.review()||jsonb_build_object('organizationId',(select org_id from prospective_fixture where name='reviewer')))$$,
 '42501','forbidden: Independent provisioned human reviewer required','reviewer cannot certify own organization');
create function pg_temp.authorize() returns jsonb language sql as $$
 select jsonb_build_object('action','authorize_file','organizationId',org_id,'uploaderId',user_id,
 'requestId','bb000000-0000-4000-8000-000000000001','fileHash',repeat('b',64),'namespace','fixture',
 'reference','Synthetic prospective original file basis','expiresAt',date_trunc('hour',clock_timestamp())+interval '1 hour','originalOperatorFile',true)
 from prospective_fixture where name='owner'
$$;
create function pg_temp.crash_after_receipt() returns void language plpgsql as $$
begin perform public.review_procurement_cohort_source_v1(pg_temp.authorize()); raise exception 'synthetic crash before commit'; end $$;
select throws_ok($$select pg_temp.crash_after_receipt()$$,'P0001','synthetic crash before commit','receipt and audit rollback together before commit');
reset role;
select is((select count(*) from procurement_cohort.file_authorizations where id='bb000000-0000-4000-8000-000000000001'),0::bigint,'crashed source grant was not committed');
select is((select count(*) from procurement_cohort.source_audit where receipt_id='bb000000-0000-4000-8000-000000000001'),0::bigint,'crashed grant audit was not acknowledged');
select test_set_auth_uid((select user_id from prospective_fixture where name='reviewer'));
select lives_ok($$select public.review_procurement_cohort_source_v1(pg_temp.authorize())$$,'actual prospective receipt commits');
select lives_ok($$select public.review_procurement_cohort_source_v1(pg_temp.authorize())$$,'lost response replays the exact receipt');
select lives_ok($$select public.review_procurement_cohort_source_v1(jsonb_build_object('action','revoke_file','organizationId',(select org_id from prospective_fixture where name='owner'),'receiptId','bb000000-0000-4000-8000-000000000001'))$$,'source withdrawal is an actual protected transaction');
select throws_ok($$select public.review_procurement_cohort_source_v1(pg_temp.authorize())$$,'PT409','conflict: Source authorization changed','late grant retry cannot undo withdrawal');
reset role;
select is(procurement_cohort.authorization_current('bb000000-0000-4000-8000-000000000001'),false,'withdrawal removes positive authority');
select is((select count(*) from procurement_cohort.file_authorizations where id='bb000000-0000-4000-8000-000000000001'),1::bigint,'immutable revoked receipt preserved');
select ok(not exists(select 1 from public.purchase_evidence where cross_org),'legacy financial permission is never promoted');
select * from finish();
rollback;
