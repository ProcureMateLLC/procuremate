begin;
\ir setup.sql
select no_plan();
create temp table pos_before as select count(*) spend_count from public.spend_events;
create temp table pos_orgs as select 'a' name,* from test_make_org('pos-a') union all select 'b',* from test_make_org('pos-b') union all select 'staff',* from test_make_org('pos-staff');
update public.users set role='staff',organization_id=(select org_id from pos_orgs where name='a') where id=(select user_id from pos_orgs where name='staff');
create temp table pos_ids as select gen_random_uuid() connection_id,gen_random_uuid() receipt_id;
create temp table pos_stock as with rows as (
 insert into public.inventory_items(organization_id,display_name,unit,quantity_on_hand)
 select org_id,'Cable','each',100 from pos_orgs where name in ('a','b') returning id,organization_id
) select * from rows;
grant select on pos_orgs,pos_ids,pos_stock to authenticated,service_role;
create function pg_temp.pos_snapshot() returns jsonb language sql immutable as $$
 select '{"version":"pos-shadow-v1","objectId":"sale-1","kind":"sale","state":"active","revision":{"id":"1","sequence":"1"},"occurredAt":null,"businessDate":"2026-10-19","transformVersion":"fixture-v1","amount":null,"eligibility":{"ownAnalytics":true,"ownPersonalization":false,"crossOrg":false,"modelTraining":false},"lines":[{"id":"line-1","catalogItemId":"sku-1","variantKey":"1m","label":"Cable","quantity":"2","unit":"each","unsupported":null,"mapping":null,"authority":null}]}'::jsonb
$$;
select ok(not has_table_privilege('anon','public.pos_shadow_observations','select'),'anonymous cannot read POS evidence');
select ok(not has_table_privilege('authenticated','public.pos_shadow_observations','insert'),'reviewers cannot import POS evidence');
select ok(not has_table_privilege('authenticated','public.pos_shadow_observations','update'),'reviewers cannot approve observations into stock');
select ok(not has_table_privilege('authenticated','public.pos_shadow_observations','delete'),'review cannot erase evidence');
select ok(not has_table_privilege('service_role','public.pos_shadow_observations','update'),'source sink cannot rewrite evidence');
select ok(not has_function_privilege('anon','public.record_pos_shadow_v1(uuid,text,uuid,uuid,jsonb)','execute'),'anonymous cannot call sink');
select ok(not has_function_privilege('authenticated','public.record_pos_shadow_v1(uuid,text,uuid,uuid,jsonb)','execute'),'users cannot forge source context');
set local role service_role;
select throws_ok($$select public.record_pos_shadow_v1((select org_id from pos_orgs where name='a'),'square',(select connection_id from pos_ids),(select receipt_id from pos_ids),pg_temp.pos_snapshot())$$,'42501',null,'unbound service input cannot impersonate the durable source consumer');
set local role postgres; -- Unit-test the private validator; real worker claims are tested in stock_authority.test.sql.
select lives_ok($$select public.record_pos_shadow_v1((select org_id from pos_orgs where name='a'),'square',(select connection_id from pos_ids),(select receipt_id from pos_ids),pg_temp.pos_snapshot())$$,'private source transaction validator records shadow observation');
select is(public.record_pos_shadow_v1((select org_id from pos_orgs where name='a'),'square',(select connection_id from pos_ids),gen_random_uuid(),pg_temp.pos_snapshot()),
 (select id from public.pos_shadow_observations limit 1),'payment/webhook/poll retry returns same observation');
select is((select count(*) from public.pos_shadow_observations),1::bigint,'duplicate transport produces one shadow snapshot');
select lives_ok($$select public.record_pos_shadow_v1((select org_id from pos_orgs where name='a'),'square',(select connection_id from pos_ids),(select receipt_id from pos_ids),jsonb_set(pg_temp.pos_snapshot(),'{lines,0,quantity}','"3"'))$$,'conflicting content is retained for explicit quarantine, not silently overwritten');
select is((select count(*) from public.pos_shadow_observations),2::bigint,'same revision with conflicting facts remains distinguishable');
select lives_ok($$select public.record_pos_shadow_v1((select org_id from pos_orgs where name='b'),'square',(select connection_id from pos_ids),(select receipt_id from pos_ids),pg_temp.pos_snapshot())$$,'separate tenant has independent source scope');
select throws_ok($$select public.record_pos_shadow_v1((select org_id from pos_orgs where name='a'),'square',(select connection_id from pos_ids),(select receipt_id from pos_ids),pg_temp.pos_snapshot()||'{"instructions":"place an order"}')$$,'22023',null,'unknown instructions never persisted');
select throws_ok($$select public.record_pos_shadow_v1((select org_id from pos_orgs where name='a'),'square',(select connection_id from pos_ids),(select receipt_id from pos_ids),jsonb_set(pg_temp.pos_snapshot(),'{eligibility,crossOrg}','true'))$$,'22023',null,'cross-business permission cannot be enabled');
select throws_ok($$select public.record_pos_shadow_v1((select org_id from pos_orgs where name='a'),'square',null,(select receipt_id from pos_ids),pg_temp.pos_snapshot())$$,'42501',null,'missing connection rejected');
set local role postgres;
select is((select sum(quantity_on_hand)::numeric from public.inventory_items where id in(select id from pos_stock)),200::numeric,'shadow import preserves opening stock exactly');
select is((select count(*) from public.inventory_changes),0::bigint,'shadow sale creates no authoritative movement or usage ledger');
select is((select count(*) from public.spend_events),(select spend_count from pos_before),'merchant sale does not create supplier spend');
select is((select count(*) from public.pos_shadow_observations where snapshot->>'occurredAt' is null and snapshot->>'businessDate'='2026-10-19'),3::bigint,'date-only historical evidence retains original date, not ingestion time');
select is((select count(*) from pg_trigger where tgrelid='public.pos_shadow_observations'::regclass and not tgisinternal),0::bigint,'no hidden stock-writing trigger');
select test_set_auth_uid((select user_id from pos_orgs where name='a'));
select is((select count(*) from public.pos_shadow_observations),2::bigint,'owner sees only own evidence');
select is((select count(*) from public.pos_shadow_observations where organization_id=(select org_id from pos_orgs where name='b')),0::bigint,'forged organization filter cannot reveal other tenant');
select throws_ok($$update public.pos_shadow_observations set snapshot='{}'$$,'42501',null,'review UI cannot write any observed state');
select throws_ok($$select public.record_pos_shadow_v1((select org_id from pos_orgs where name='a'),'square',(select connection_id from pos_ids),(select receipt_id from pos_ids),pg_temp.pos_snapshot())$$,'42501',null,'owner cannot bypass source auth via direct RPC');
set local role postgres;
select test_set_auth_uid((select user_id from pos_orgs where name='staff'));
select is((select count(*) from public.pos_shadow_observations),0::bigint,'staff cannot read POS source evidence');
set local role postgres;
select is((select sum(quantity_on_hand)::numeric from public.inventory_items where id in(select id from pos_stock)),200::numeric,'review and attempted writes still preserve stock');
select * from finish();
rollback;
