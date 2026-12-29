begin;
\ir setup.sql
select no_plan();
create temp table usage_before as select count(*) spend_count from public.spend_events;

create temp table usage_orgs as
 select 'a' name,* from test_make_org('usage-a') union all
 select 'b',* from test_make_org('usage-b') union all
 select 'staff',* from test_make_org('usage-staff');
update public.users set role='staff', organization_id=(select org_id from usage_orgs where name='a')
 where id=(select user_id from usage_orgs where name='staff');
create temp table usage_items as
 with made as (insert into public.inventory_items(organization_id,display_name,unit,quantity_on_hand)
  select org_id,'Exact test item','each',100 from usage_orgs where name in ('a','b') returning id,organization_id)
 select * from made;
grant select on usage_orgs,usage_items to authenticated;
create function pg_temp.coverage() returns jsonb language sql immutable as $$
 select '{"version":"consumption-coverage-v1","sourceKey":"test-source","evidenceId":"test-capture","ownAnalytics":true,"verifiedFrom":"2026-10-18T00:00:00Z","verifiedThrough":"2026-10-25T00:00:00Z","interruptions":[]}'::jsonb
$$;
select ok(public.consumption_context_valid_v1(null),'missing coverage stays unknown and valid');
select ok(public.consumption_context_valid_v1(pg_temp.coverage()),'versioned coverage accepted');
select ok(not public.consumption_context_valid_v1(pg_temp.coverage() || '{"authority":"stock"}'),'unknown authority rejected');
select ok(not public.consumption_context_valid_v1(pg_temp.coverage() - 'evidenceId'),'evidence lineage required');
select ok(not public.consumption_context_valid_v1(pg_temp.coverage() || '{"verifiedFrom":"2026-10-26T00:00:00Z"}'),'backward interval rejected');
select ok(not public.consumption_context_valid_v1(pg_temp.coverage() || '{"verifiedFrom":"yesterday"}'),'relative or invented timestamps rejected');
select ok(not public.consumption_context_valid_v1(pg_temp.coverage() || '{"interruptions":[{"from":"2026-10-20T00:00:00Z","through":"2026-10-21T00:00:00Z","reason":"unknown"}]}'),'unknown interruption rejected');
select ok(public.consumption_context_valid_v1(pg_temp.coverage() || jsonb_build_object('interruptions',jsonb_build_array(jsonb_build_object('from','2026-10-20T00:00:00Z','through','2026-10-21T00:00:00Z','reason',reason)))),'explicit interruption accepted: ' || reason)
 from unnest(array['missing_sync','closed','stockout']) reason;

insert into public.inventory_changes(organization_id,inventory_item_id,source,quantity_delta,created_at,
 source_effective_at,is_historical,consumption_eligible,consumption_subtype,consumption_context)
 select organization_id,id,'manual',-7,'2026-10-25T00:00:00Z','2026-08-26T00:00:00Z',true,true,'sale',pg_temp.coverage() from usage_items;
insert into public.inventory_changes(organization_id,inventory_item_id,source,quantity_delta,created_at,source_business_date,is_historical,consumption_eligible)
 select organization_id,id,'manual',-3,'2026-10-25T00:00:00Z','2026-09-12',true,true from usage_items;
insert into public.inventory_changes(organization_id,inventory_item_id,source,quantity_delta)
 select organization_id,id,'manual',-1 from usage_items;
select is((select sum(quantity_on_hand)::numeric from public.inventory_items where id in (select id from usage_items)),200::numeric,'inserting historical demand does not deduct newly counted opening balances');
select is((select count(*) from public.spend_events),(select spend_count from usage_before),'usage evidence does not manufacture spend');
select is((select count(*) from public.inventory_changes where source_effective_at='2026-08-26T00:00:00Z'),2::bigint,'source history retains original time, not ingestion day');
select is((select count(*) from public.inventory_changes where source_business_date='2026-09-12' and source_effective_at is null),2::bigint,'date-only source evidence does not invent an instant');
select is((select count(*) from public.inventory_changes where not is_historical and consumption_context is null),2::bigint,'old local writers work and do not manufacture verified coverage');
select throws_ok($$update public.inventory_changes set source_effective_at='infinity'$$,'23514',null,'nonfinite source time rejected');
select throws_ok($$update public.inventory_changes set consumption_subtype='purchase'$$,'23514',null,'purchase is not a consumption subtype');
select throws_ok($$update public.inventory_changes set consumption_context='{}'$$,'23514',null,'invalid coverage cannot be persisted');
select throws_ok($$update public.inventory_changes set consumption_context=pg_temp.coverage() || '{"ownAnalytics":false}',consumption_eligible=true$$,'23514',null,'explicit restricted source cannot be marked eligible');
select ok(not has_table_privilege('authenticated','public.inventory_changes','insert'),'users cannot forge source/coverage evidence');
select ok(not has_table_privilege('authenticated','public.inventory_changes','update'),'users cannot rewrite coverage');
select ok(not has_function_privilege('anon','public.consumption_context_valid_v1(jsonb)','execute'),'anonymous cannot call validator');
select test_set_auth_uid((select user_id from usage_orgs where name='a'));
select is((select count(*) from public.inventory_changes),3::bigint,'owner reads own source history only through RLS');
select is((select count(*) from public.inventory_changes where organization_id=(select org_id from usage_orgs where name='b')),0::bigint,'explicit other-tenant predicate returns nothing');
select throws_ok($$update public.inventory_changes set consumption_eligible=true$$,'42501',null,'owner cannot certify history');
set local role postgres;
select test_set_auth_uid((select user_id from usage_orgs where name='staff'));
select is((select count(*) from public.inventory_changes),3::bigint,'staff reads only own tenant history');
select throws_ok($$update public.inventory_changes set consumption_context=pg_temp.coverage()$$,'42501',null,'staff cannot grant analytics authority');
select * from finish();
rollback;
