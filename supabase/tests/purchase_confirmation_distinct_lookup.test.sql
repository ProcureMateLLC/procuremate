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

-- Count invocations while delegating to the actual matcher. No replacement data,
-- production grant or mocked matching result; everything rolls back below.
create temp table candidate_calls(called boolean);
grant select on candidate_calls to authenticated;
do $$begin
 execute replace(pg_get_functiondef('public.purchase_financial_candidates_v1(jsonb,text)'::regprocedure),
  'public.purchase_financial_candidates_v1(', 'pg_temp.real_purchase_financial_candidates(');
end$$;
revoke all on function pg_temp.real_purchase_financial_candidates(jsonb,text) from public,anon,authenticated,service_role;
create or replace function public.purchase_financial_candidates_v1(p_identity jsonb,p_type text) returns jsonb
language plpgsql security definer set search_path='' as $$begin
 insert into pg_temp.candidate_calls values(true);
 return pg_temp.real_purchase_financial_candidates(p_identity,p_type);
end$$;
select ok(not has_function_privilege('authenticated','public.purchase_financial_candidates_v1(jsonb,text)','execute'),'matcher remains private');
select pg_temp.stage('file',jsonb_build_array(pg_temp.record('first','purchase','101'),pg_temp.record('second','purchase','101'),pg_temp.record('undecided','purchase','101')));
insert into financial_file_results values('first',pg_temp.confirm('file','first',jsonb_set(pg_temp.review(),'{distinctPurchase}','true')));
select is((select value->>'state' from financial_file_results where name='first'),'confirmed','explicit separate purchase is confirmed');
select is((select count(*) from candidate_calls),0::bigint,'explicit separation does not enumerate unused alternative purchases');
insert into financial_file_results values('second',pg_temp.confirm('file','second',jsonb_set(pg_temp.review(),'{distinctPurchase}','true')));
select is((select value->>'state' from financial_file_results where name='second'),'confirmed','separate purchase remains explicit even with matching prior evidence');
select is((select count(*) from candidate_calls),0::bigint,'matching prior purchases do not add unnecessary lookup to explicit separation');
select is(pg_temp.confirm('file','second',jsonb_set(pg_temp.review(),'{distinctPurchase}','true')),(select value from financial_file_results where name='second'),'replay returns the original receipt');
reset role;
truncate candidate_calls;
select test_set_auth_uid((select user_id from financial_file_org));
insert into financial_file_results values('undecided',pg_temp.confirm('file','undecided',pg_temp.review()));
select is((select value->>'state' from financial_file_results where name='undecided'),'needs_review','without explicit separation duplicate evidence still needs a decision');
select is((select jsonb_array_length(value->'candidates') from financial_file_results where name='undecided'),2,'all actual matching purchases remain visible');
select is((select count(*) from candidate_calls),1::bigint,'unresolved decision uses the real matcher');
select is(public.confirm_purchase_invoice_v1(jsonb_build_object('command',jsonb_build_object('version','purchase-confirmation-v1',
 'invoiceId',(select value->'invoiceId' from financial_file_results where name='undecided'),'action','preview',
 'identity',jsonb_build_object('supplier','repair shop','reference',null,'businessDate','2025-02-28','currency','USD','exponent',2,'grossMinor','101')),
 'sourceHash',null,'expectedFilePath',null))->>'state','needs_review','preview remains a real matching review');
select is((select count(*) from candidate_calls),2::bigint,'preview still invokes the actual matcher');
insert into financial_file_results values('linked',pg_temp.confirm('file','undecided',
 jsonb_set(pg_temp.review(),'{linkClaimId}',(select value#>'{purchase,claimId}' from financial_file_results where name='first'))));
select is((select value->>'state' from financial_file_results where name='linked'),'linked','linking still validates and attaches existing purchase evidence');
select is((select count(*) from candidate_calls),3::bigint,'link decisions keep the actual matching validation');
select is((select count(*) from public.spend_events),2::bigint,'linked evidence and retry cannot multiply spend');
select is((select count(*) from public.spend_events where measure_kind='cash_settlement'),0::bigint,'confirmation supplies no payment evidence');
select is((select count(*) from public.inventory_changes),0::bigint,'confirmation never receives stock');
select throws_ok($$select pg_temp.confirm('file','second',jsonb_set(pg_temp.review(),'{distinctPurchase}','"true"'))$$,
 '22023','invalid: Explicit purchase review required','a truthy string cannot take the explicit boolean path');
reset role;
select ok(not has_function_privilege('authenticated','public.import_purchase_record_v1(jsonb)','execute'),'raw import stays denied');
select ok(not has_function_privilege('service_role','public.confirm_purchase_file_record_v1(uuid,text,text,jsonb)','execute'),'workers cannot confirm files');
select * from finish();
rollback;
