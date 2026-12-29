begin;
\ir setup.sql
select no_plan();
create temp table financial_file_org as select * from test_make_org('financial-file');
create temp table financial_file_results(name text primary key, value jsonb);
grant select on financial_file_org to authenticated,service_role;
grant all on financial_file_results to authenticated,service_role;
create function pg_temp.record(p_id text,p_kind text,p_amount text) returns jsonb language sql as $$
 select jsonb_build_object('id',p_id,'kind',p_kind,'date','2025-02-28','supplier','repair shop','currency','USD','exponent',2,'amountMinor',p_amount,
 'reference',null,'description',null,'category',null,'relatedRecordId',null)
$$;
create function pg_temp.review(p_original uuid default null,p_target uuid default null) returns jsonb language sql as $$
 select jsonb_build_object('distinctPurchase',false,'linkClaimId',null,'originalEventId',p_original,'paymentTargetId',p_target)
$$;
create function pg_temp.stage(p_name text,p_records jsonb) returns void language plpgsql as $$
declare f jsonb; lease jsonb;
begin
 perform test_set_auth_uid((select user_id from financial_file_org));
 f:=public.retain_purchase_file_v1(jsonb_build_object('format','json','namespace','expenses','content',p_records::text,
 'mapping',jsonb_build_object('id','id','kind','kind','date','date','supplier','supplier','currency','currency','exponent','exponent','amountMinor','amountMinor',
 'reference',null,'description',null,'category',null,'relatedRecordId',null),'sourceRights',true,'ownPersonalization',false));
 insert into financial_file_results values(p_name,f);
 execute 'reset role';
 perform set_config('request.jwt.claims','{"role":"service_role"}',true);
 perform set_config('request.jwt.claim.sub','',true);
 execute 'set local role service_role';
 lease:=public.source_worker_lease_v1((f->>'connectionId')::uuid,'file');
 perform public.claim_purchase_file_v1((f->>'connectionId')::uuid,(lease->>'token')::uuid,(f->>'fileId')::uuid);
 perform public.stage_purchase_file_v1((f->>'connectionId')::uuid,(lease->>'token')::uuid,(f->>'fileId')::uuid,f->>'hash',jsonb_build_object('ready',true,'records',p_records));
 perform public.source_worker_release_v1((f->>'connectionId')::uuid,(lease->>'token')::uuid);
 execute 'reset role';
 perform test_set_auth_uid((select user_id from financial_file_org));
end $$;
create function pg_temp.confirm(p_file text,p_record text,p_review jsonb) returns jsonb language sql as $$
 select public.confirm_purchase_file_record_v1((value->>'fileId')::uuid,value->>'hash',p_record,p_review) from financial_file_results where name=p_file
$$;
create function pg_temp.event(p_name text) returns uuid language sql as $$ select (value#>>'{purchase,events,0,eventId}')::uuid from financial_file_results where name=p_name $$;

select pg_temp.stage('file',jsonb_build_array(pg_temp.record('bill','purchase','10000'),pg_temp.record('cash','payment','8000'),pg_temp.record('credit','credit','-2000'),pg_temp.record('refund','refund','-1000')));
insert into financial_file_results values('bill',pg_temp.confirm('file','bill',pg_temp.review()));
select is((select value->>'state' from financial_file_results where name='bill'),'confirmed','retained purchase confirms through the protected boundary');
insert into financial_file_results values('cash',pg_temp.confirm('file','cash',pg_temp.review(null,pg_temp.event('bill'))));
select is(pg_temp.confirm('file','cash',pg_temp.review(null,pg_temp.event('bill'))),(select value from financial_file_results where name='cash'),'payment retry returns its committed receipt');
insert into financial_file_results values('credit',pg_temp.confirm('file','credit',pg_temp.review(pg_temp.event('bill'))));
insert into financial_file_results values('refund',pg_temp.confirm('file','refund',pg_temp.review(pg_temp.event('cash'),pg_temp.event('bill'))));
select is((select sum(amount_minor)::text from public.spend_events where measure_kind in ('verified_purchase','supplier_credit')),'8000','purchase and credit reconcile independently');
select is((select sum(amount_minor)::text from public.spend_events where measure_kind in ('cash_settlement','cash_refund')),'7000','payment and refund reconcile independently');
select is((select sum(amount_minor)::text from public.spend_evidence_allocations where allocation_basis='financial_fact'),'7000','allocation follows actual payment evidence');
select is((select count(*) from public.inventory_changes),0::bigint,'invoice, credit, payment and financial refund add no stock');
select pg_temp.stage('overlap',jsonb_build_array(pg_temp.record('bill','purchase','10000'),pg_temp.record('cash','payment','8000')));
select is(pg_temp.confirm('overlap','bill',pg_temp.review()),(select value from financial_file_results where name='bill'),'overlapping file shares the same economic receipt');
select is(pg_temp.confirm('overlap','cash',pg_temp.review(null,pg_temp.event('bill'))),(select value from financial_file_results where name='cash'),'overlapping payment is not duplicated');
select is((select count(*) from public.spend_events),4::bigint,'overlap adds evidence without multiplying spend');
select pg_temp.stage('revision',jsonb_build_array(pg_temp.record('bill','purchase','9000')));
select throws_ok($$select pg_temp.confirm('revision','bill',pg_temp.review())$$,'23505','conflict: Stable imported record changed','changed source record requires reconciliation rather than a second purchase');
reset role;
select is((select receipt from public.source_intake where id=(select (value->>'fileId')::uuid from financial_file_results where name='revision')),null::jsonb,'failed revision has no success receipt');
select is((select count(*) from public.spend_events),4::bigint,'revision failure rolls back financial effect');
select ok(not has_function_privilege('authenticated','public.import_purchase_record_v1(jsonb)','execute'),'raw import remains denied throughout the real wrapper test');
select ok(not has_function_privilege('service_role','public.confirm_purchase_file_record_v1(uuid,text,text,jsonb)','execute'),'worker still cannot confirm any retained financial effect');
select * from finish();
rollback;
