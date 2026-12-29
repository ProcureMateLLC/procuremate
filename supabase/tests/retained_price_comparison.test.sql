begin;
\ir setup.sql
select no_plan();
select has_column('public','vendor_prices','comparison_evidence','comparison uses the existing price history');
select ok(not has_function_privilege('anon','public.engine_record_price_comparison_v1(uuid,uuid,uuid,uuid,jsonb,jsonb)','execute'),'anonymous cannot forge retained quotes');
select ok(not has_function_privilege('authenticated','public.engine_record_price_comparison_v1(uuid,uuid,uuid,uuid,jsonb,jsonb)','execute'),'authenticated callers cannot forge producer output');
select ok(has_function_privilege('service_role','public.engine_record_price_comparison_v1(uuid,uuid,uuid,uuid,jsonb,jsonb)','execute'),'existing trusted engine can retain producer output');
create temp table price_org as select * from test_make_org('retained-price');
grant select on price_org to authenticated,service_role;
select throws_ok($$select public.engine_record_price_comparison_v1((select org_id from price_org),gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),'{}','{}')$$,
 '42501','Price research permission required','a privileged worker still needs a current permitted operator');
update public.users set role='staff' where id=(select user_id from price_org);
select throws_ok($$select public.engine_record_price_comparison_v1((select org_id from price_org),(select user_id from price_org),gen_random_uuid(),gen_random_uuid(),'{}','{}')$$,
 '42501','Price research permission required','a privileged worker cannot upgrade staff permission');
update public.users set role='owner' where id=(select user_id from price_org);
select throws_ok($$select public.engine_record_price_comparison_v1((select org_id from price_org),(select user_id from price_org),gen_random_uuid(),gen_random_uuid(),'{}','{}')$$,
 '42501','Exact product and destination unavailable','missing exact identity is not a quote');
select test_set_auth_uid((select user_id from price_org));
select throws_ok($$select public.engine_record_price_comparison_v1((select org_id from price_org),(select user_id from price_org),gen_random_uuid(),gen_random_uuid(),'{}','{}')$$,
 '42501',null,'direct RPC execution remains denied even to an owner');
select * from finish();
rollback;
