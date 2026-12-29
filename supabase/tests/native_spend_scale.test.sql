begin;
\ir setup.sql
\ir fixtures/purchasing-evidence-input.sql
select no_plan();
-- A distinct posting envelope per purchase, as native file confirmation creates.
-- This reader fixture uses bulk synthetic rows, not a replacement ingestion path.
-- The separate browser scale test posts all 10,000 through real retained files.
create temp table native_scale_orgs as select n,o.* from generate_series(0,30) n
 cross join lateral test_make_org('native-spend-scale-'||n) o;
grant select on native_scale_orgs to authenticated;
create temp table native_scale_ids as select n,gen_random_uuid() claim_id,gen_random_uuid() evidence_id,gen_random_uuid() event_id
 from generate_series(1,10000) n;
insert into public.purchase_source_claims(id,organization_id,provider,economic_object_id,revision,payload_hash,receipt)
 select i.claim_id,o.org_id,'file','native-scale-'||i.n,'1','synthetic',jsonb_build_object('evidenceId',i.evidence_id)
 from native_scale_ids i cross join native_scale_orgs o where o.n=0;
insert into public.purchase_evidence(id,organization_id,claim_id,document_id,document_type,business_date,transform_version,own_analytics,own_personalization,created_by)
 select i.evidence_id,o.org_id,i.claim_id,'native-scale-'||i.n,'invoice','2025-02-28','fixture',true,false,o.user_id
 from native_scale_ids i cross join native_scale_orgs o where o.n=0;
insert into public.spend_events(id,organization_id,source,created_by,verification_state,measure_kind,amount_minor,currency,currency_exponent,
 amount_basis,business_date,evidence_version,claim_id,source_line_id,adjustments,item_name)
 select i.event_id,o.org_id,'purchase_evidence',o.user_id,'verified','verified_purchase',101,'USD',2,'gross','2025-02-28',
 'restock-v2-binding-2026-10-25-draft.1',i.claim_id,'line-1','[]','Sanitized native scale row'
 from native_scale_ids i cross join native_scale_orgs o where o.n=0;
-- Give the other tenants their real authenticated posting envelope too. The
-- reader must plan the supplied scope, not average it across many small tenants.
do $$declare o record; begin for o in select * from native_scale_orgs where n>0 loop
 perform test_set_auth_uid(o.user_id);
 perform public.post_purchase_evidence_v1(pg_temp.purchase_input('other-scale-tenant'));
 execute 'reset role';
end loop; end$$;
analyze public.spend_events;
analyze public.purchase_source_claims;
analyze public.purchase_evidence;
analyze public.spend_evidence_allocations;
create function pg_temp.native_scale_request() returns jsonb language sql as $$
 select '{"start":"2025-02-01","end":"2025-03-01","timezone":"UTC","dateBasis":"purchase_business_date","amountBasis":"gross","currencyMode":"group_original","pageSize":500,"cursor":null,"filters":{"roomIds":null,"buildingIds":null,"productIds":null,"supplier":null,"category":null,"buyerId":null,"buyerScope":"all","currency":null}}'::jsonb
$$;
create temp table native_scale_results(name text primary key,value jsonb);
grant all on native_scale_results to authenticated;
-- Match the production role's actual deadline, without extending it for scale.
set local statement_timeout='3s';
set local plan_cache_mode=force_generic_plan;
select test_set_auth_uid((select user_id from native_scale_orgs where n=0));
insert into native_scale_results values('spend',public.load_spend_metrics_v1(public.current_organization_id(),pg_temp.native_scale_request()));
select is((select value#>>'{coverage,factCount}' from native_scale_results where name='spend'),'10000','all distinct native purchases fit the actual scoped read deadline');
select is((select b->>'amountMinor' from native_scale_results,jsonb_array_elements(value->'buckets') b where name='spend' and b->>'dimension'='total'),'1010000','exact captured total is complete');
select is((select jsonb_array_length(value->'facts') from native_scale_results where name='spend'),500,'page size does not truncate aggregate');
insert into native_scale_results values('repeat',public.load_repeat_purchases_v1(public.current_organization_id(),pg_temp.native_scale_request()));
select is((select value->'facts' from native_scale_results where name='repeat'),'[]'::jsonb,'unlicensed and unmapped history never becomes repeat recommendations');
select is((select value#>>'{coverage,sourceCoverage}' from native_scale_results where name='spend'),'unknown','captured spend does not claim complete business coverage');
select is(public.load_spend_metrics_v1(public.current_organization_id(),jsonb_set(pg_temp.native_scale_request(),'{filters,supplier}',to_jsonb($text$' or true; --$text$::text)))#>>'{coverage,factCount}','0','supplier text remains a bound value, never SQL');
select throws_ok($$select public.load_spend_metrics_v1((select org_id from native_scale_orgs where n=1),pg_temp.native_scale_request())$$,'42501','forbidden: Spend scope unavailable','scale cannot bypass tenant identity');
select test_set_auth_uid((select user_id from native_scale_orgs where n=1));
select is(public.load_spend_metrics_v1(public.current_organization_id(),pg_temp.native_scale_request())#>>'{coverage,factCount}','1','small tenant remains isolated after large tenant read');
reset role;
select ok(not has_function_privilege('authenticated','public.spend_metric_rows_v1(uuid,jsonb)','execute'),'scope helper remains private');
select ok(not has_function_privilege('service_role','public.load_spend_metrics_v1(uuid,jsonb)','execute'),'worker cannot impersonate report reader');
-- The cheaper root-only plan must still traverse real corrections. Permissions
-- on an out-of-window correction exclude its entire financial lineage.
grant select on native_scale_ids to authenticated;
select test_set_auth_uid((select user_id from native_scale_orgs where n=0));
insert into native_scale_results values('credit',public.post_purchase_evidence_v1(
 jsonb_set(jsonb_set(jsonb_set(jsonb_set(jsonb_set(pg_temp.purchase_input('native-scale-credit'),
 '{facts,0,measureKind}','"supplier_credit"'),'{facts,0,money,amountMinor}','"-20"'),
 '{facts,0,allocations,0,amountMinor}','"-20"'),'{evidence,documentType}','"credit_note"'),
 '{facts,0,originalEventId}',(select to_jsonb(event_id) from native_scale_ids where n=1))));
insert into native_scale_results values('with-credit',public.load_spend_metrics_v1(public.current_organization_id(),pg_temp.native_scale_request()));
select is((select value#>>'{coverage,factCount}' from native_scale_results where name='with-credit'),'10001','non-null correction parent remains in the full scale result');
select is((select b->>'amountMinor' from native_scale_results,jsonb_array_elements(value->'buckets') b where name='with-credit' and b->>'dimension'='total'),'1009980','linked credit reduces the exact large-tenant total once');
insert into native_scale_results values('restricted-credit',public.post_purchase_evidence_v1(
 jsonb_set(jsonb_set(jsonb_set(jsonb_set(jsonb_set(jsonb_set(jsonb_set(pg_temp.purchase_input('native-scale-restricted-credit'),
 '{facts,0,measureKind}','"supplier_credit"'),'{facts,0,money,amountMinor}','"-10"'),
 '{facts,0,allocations,0,amountMinor}','"-10"'),'{evidence,documentType}','"credit_note"'),
 '{facts,0,originalEventId}',(select to_jsonb(event_id) from native_scale_ids where n=1)),
 '{businessDate}','"2025-03-02"'),'{eligibility,ownAnalytics}','false')));
insert into native_scale_results values('restricted-lineage',public.load_spend_metrics_v1(public.current_organization_id(),pg_temp.native_scale_request()));
select is((select value#>>'{coverage,factCount}' from native_scale_results where name='restricted-lineage'),'9999','restricted out-of-window correction excludes the original and in-window credit');
select is((select value#>>'{coverage,excludedFactCount}' from native_scale_results where name='restricted-lineage'),'2','excluded in-window lineage remains visible as missing coverage');
select is((select b->>'amountMinor' from native_scale_results,jsonb_array_elements(value->'buckets') b where name='restricted-lineage' and b->>'dimension'='total'),'1009899','restriction cannot expose an unadjusted original purchase');
select * from finish();
rollback;
