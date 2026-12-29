begin;
\ir setup.sql
\ir fixtures/purchase-confirmation-input.sql
select no_plan();
create temp table capture_org as select 'a' name,* from test_make_org('gmail-capture-a') union all select 'b',* from test_make_org('gmail-capture-b');
create temp table capture_v(name text primary key,value jsonb);
grant select on capture_org to authenticated,service_role;
grant all on capture_v to authenticated,service_role;
create function pg_temp.cid() returns uuid language sql as $$select (value->>'connectionId')::uuid from capture_v where name='connection'$$;
create function pg_temp.tok() returns uuid language sql as $$select (value->>'token')::uuid from capture_v where name='lease'$$;
create function pg_temp.iid() returns uuid language sql as $$select (value->>'intakeId')::uuid from capture_v where name='claim'$$;
create function pg_temp.pid() returns uuid language sql as $$select (value->>'partId')::uuid from capture_v where name='part'$$;
create function pg_temp.worker() returns void language plpgsql as $$begin perform set_config('request.jwt.claims','{"role":"service_role"}',true); perform set_config('request.jwt.claim.sub','',true); execute 'set local role service_role'; end$$;
create function pg_temp.crash_settlement() returns void language plpgsql as $$begin
 perform public.source_extraction_settle_v1((select (value->>'token')::uuid from capture_v where name='call'),(select value from capture_v where name='response'),600);
 raise exception 'synthetic crash before commit' using errcode='P0001'; end$$;
select has_function('public','gmail_document_part_v1',array['uuid','uuid','uuid','text','text'],'durable document binding exists');
select ok(not has_function_privilege('authenticated','public.source_extraction_reserve_v1(uuid,uuid,uuid,uuid,integer,text,integer)','EXECUTE'),'browser cannot reserve arbitrary source credit');
select ok(not has_function_privilege('service_role','public.write_invoice_capture_v1(jsonb)','EXECUTE'),'worker still cannot confirm purchases');
select ok(not has_table_privilege('service_role','public.source_extraction_calls','INSERT'),'no direct privileged reservation writes');
select test_set_auth_uid((select user_id from capture_org where name='a'));
select public.begin_mailbox_oauth_v1((select org_id from capture_org where name='a'),repeat('d',64),repeat('x',43),'{"version":"gmail-consent-v1","folders":"inbox","historyDays":30,"purpose":"invoice_and_order_evidence","retention":"transient_body_retained_business_evidence","acknowledged":true}');
insert into capture_v values('proof',public.consume_mailbox_oauth_v2((select org_id from capture_org where name='a'),repeat('d',64),repeat('x',43)));
reset role;
select pg_temp.worker();
insert into capture_v values('connection',public.prepare_gmail_source_v1(repeat('d',64),(select value->>'proof' from capture_v where name='proof'),'capture@example.test'));
select public.complete_gmail_source_v1(repeat('d',64),(select value->>'proof' from capture_v where name='proof'),pg_temp.cid(),(select (value->>'generation')::bigint from capture_v where name='connection'),
 '10','{"version":"source-aes256gcm-v1","keyId":"fixture","iv":"AAAAAAAAAAAAAAAA","ciphertext":"e30=","tag":"AAAAAAAAAAAAAAAAAAAAAA=="}');
insert into capture_v values('lease',public.source_worker_lease_v1(pg_temp.cid(),'gmail'));
select public.source_accept_page_v1(pg_temp.cid(),pg_temp.tok(),0,'{}',jsonb_build_array(jsonb_build_object('objectId','mail-1','revision','10','deliveryId','delivery-1','effectiveAt',null,'payload',jsonb_build_object('id','mail-1','change','inspect','candidateSource','history'))));
insert into capture_v values('claim',public.source_claim_v1(pg_temp.cid(),pg_temp.tok()));
insert into capture_v values('part',public.gmail_document_part_v1(pg_temp.cid(),pg_temp.tok(),pg_temp.iid(),repeat('a',64),'application/pdf'));
select is(public.gmail_document_part_v1(pg_temp.cid(),pg_temp.tok(),pg_temp.iid(),repeat('a',64),'application/pdf'),(select value from capture_v where name='part'),'same content/revision retry reuses protected part');
select throws_ok($$select public.gmail_document_part_v1(pg_temp.cid(),pg_temp.tok(),gen_random_uuid(),repeat('a',64),'application/pdf')$$,'42501',null,'worker cannot supply an unclaimed intake');
select throws_ok($$select public.source_extraction_reserve_v1(pg_temp.cid(),pg_temp.tok(),pg_temp.iid(),pg_temp.pid(),0,'arbitrary-model',4096)$$,'22023',null,'unpriced model cannot bypass fixed budget');
select throws_ok($$select public.source_extraction_reserve_v1(pg_temp.cid(),pg_temp.tok(),pg_temp.iid(),pg_temp.pid(),1,'claude-sonnet-4-6',4096)$$,'22023',null,'attempts cannot jump ahead');
insert into capture_v values('call',public.source_extraction_reserve_v1(pg_temp.cid(),pg_temp.tok(),pg_temp.iid(),pg_temp.pid(),0,'claude-sonnet-4-6',4096));
select throws_ok($$select public.source_extraction_reserve_v1(pg_temp.cid(),pg_temp.tok(),pg_temp.iid(),pg_temp.pid(),0,'claude-sonnet-4-6',4096)$$,'23505',null,'lost response cannot cause another paid call');
insert into capture_v values('response','{"model":"claude-sonnet-4-6","content":[],"stop_reason":"end_turn","usage":{"input_tokens":100,"output_tokens":20,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}');
select throws_ok($$select public.source_extraction_settle_v1((select (value->>'token')::uuid from capture_v where name='call'),(select value from capture_v where name='response'),0)$$,'22023',null,'privileged worker cannot claim zero instead of actual priced usage');
select throws_ok($$select pg_temp.crash_settlement()$$,'P0001','synthetic crash before commit','crash before transaction commit rolls back response and usage');
reset role;
select is((select count(*) from public.ai_call_log where organization_id=(select org_id from capture_org where name='a')),0::bigint,'failed settlement leaves no partial usage entry');
select is((select response from public.source_extraction_calls where part_id=pg_temp.pid()),null::jsonb,'failed settlement preserves unknown-result reservation');
select pg_temp.worker();
select lives_ok($$select public.source_extraction_settle_v1((select (value->>'token')::uuid from capture_v where name='call'),(select value from capture_v where name='response'),600)$$,'usage and response settle in one transaction');
select lives_ok($$select public.source_extraction_settle_v1((select (value->>'token')::uuid from capture_v where name='call'),(select value from capture_v where name='response'),600)$$,'receipt retry does not meter twice');
select is(public.source_extraction_reserve_v1(pg_temp.cid(),pg_temp.tok(),pg_temp.iid(),pg_temp.pid(),0,'claude-sonnet-4-6',4096)->'response',(select value from capture_v where name='response'),'known response replays without external request');
select throws_ok($$select public.source_extraction_settle_v1(gen_random_uuid(),(select value from capture_v where name='response'),600)$$,'42501',null,'unbound privileged worker usage rejected');
select throws_ok($$select public.source_extraction_settle_v1((select (value->>'token')::uuid from capture_v where name='call'),jsonb_set((select value from capture_v where name='response'),'{usage,input_tokens}','200'),900)$$,'23505',null,'settled receipt cannot change its cost or response');
reset role;
select is((select count(*) from public.ai_call_log where organization_id=(select org_id from capture_org where name='a')),1::bigint,'one existing AI usage ledger entry');
select is((select sum(cost_micros) from public.ai_call_log where organization_id=(select org_id from capture_org where name='a')),600::numeric,'actual usage, not reserved ceiling, is reported');
select is((select count(*) from public.spend_events where organization_id=(select org_id from capture_org where name='a')),0::bigint,'extraction is not a purchase or payment');
select pg_temp.worker();
insert into capture_v values('other_part',public.gmail_document_part_v1(pg_temp.cid(),pg_temp.tok(),pg_temp.iid(),repeat('b',64),'application/pdf'));
select public.record_ai_spend((select org_id from capture_org where name='a'),'claude-sonnet-4-6','anthropic','invoice',0,0,0,0,
 (select greatest(0,included_micros-included_used_micros)+greatest(0,purchased_granted_micros-purchased_spent_micros)-1000000 from public.ai_credit_state((select org_id from capture_org where name='a'))));
select throws_ok($$select public.source_extraction_reserve_v1(pg_temp.cid(),pg_temp.tok(),pg_temp.iid(),(select (value->>'partId')::uuid from capture_v where name='other_part'),0,'claude-sonnet-4-6',4096)$$,
 '42501','forbidden: Insufficient unreserved source credit','insufficient real credit refuses a new paid call');
reset role;
insert into storage.objects(bucket_id,name) values('invoices',(select value->>'sourcePath' from capture_v where name='part'));
insert into capture_v values('stage',jsonb_build_object('document',jsonb_build_object('version','invoice-document-v2','authority','draft','lines','[]'::jsonb),
 'retainedHash',repeat('a',64),'sourceRevision','10','receivedAt','2026-10-27T00:00:00Z','kind','invoice'));
select pg_temp.worker();
insert into capture_v values('review',to_jsonb(public.gmail_stage_review_v1(pg_temp.cid(),pg_temp.tok(),pg_temp.iid(),pg_temp.pid(),(select value from capture_v where name='stage'))));
select is(to_jsonb(public.gmail_stage_review_v1(pg_temp.cid(),pg_temp.tok(),pg_temp.iid(),pg_temp.pid(),(select value from capture_v where name='stage'))),(select value from capture_v where name='review'),'stage retry returns one saved review');
select lives_ok($$select public.gmail_finish_capture_v1(pg_temp.cid(),pg_temp.tok(),pg_temp.iid(),array[(select (value#>>'{}')::uuid from capture_v where name='review')],'{}','review_required')$$,'source claim and review receipt commit');
reset role;
select is((select state from public.source_intake where id=pg_temp.iid()),'review','candidate becomes actionable review');
select test_set_auth_uid((select user_id from capture_org where name='b'));
select throws_ok($$select public.load_invoice_capture_v1((select (value#>>'{}')::uuid from capture_v where name='review'))$$,'42501',null,'other tenant cannot read captured document');
select ok(not public.invoice_capture_source_allowed_v1((select value->>'sourcePath' from capture_v where name='part')),'other tenant cannot read source namespace');
reset role;
select test_set_auth_uid((select user_id from capture_org where name='a'));
select ok(public.invoice_capture_source_allowed_v1((select value->>'sourcePath' from capture_v where name='part')),'owner can inspect retained evidence');
select throws_ok($$select public.write_invoice_capture_v1(jsonb_build_object('id',gen_random_uuid(),'requestId',gen_random_uuid(),'revision',0,'action','create','document',(select value->'document' from capture_v where name='stage'),'sourcePath',(select value->>'sourcePath' from capture_v where name='part'),'sourceHash',repeat('a',64)))$$,'42501',null,'operator cannot launder protected file into another source-free draft');
reset role;
-- Roll back each local fixture mutation inside the helper, including the actual
-- decision, without rolling back pgTAP's assertion counter. JWT remains the owner.
create function pg_temp.review_completion(p_state text,p_gap boolean,p_other boolean) returns text language plpgsql as $$
declare result text;
begin
 begin
  update public.source_intake set state=p_state,
   receipt=receipt || jsonb_build_object('gaps',case when p_gap then '["missing_attachment"]'::jsonb else '[]'::jsonb end,
    'reviews',(receipt->'reviews') || case when p_other then jsonb_build_array(gen_random_uuid()) else '[]'::jsonb end)
   where id=pg_temp.iid();
  perform public.write_invoice_capture_v2(jsonb_build_object('id',(select value#>>'{}' from capture_v where name='review'),
   'requestId',gen_random_uuid(),'revision',1,'action','reject'));
  select state into result from public.source_intake where id=pg_temp.iid();
  raise exception 'rollback local decision fixture' using errcode='Z0001';
 exception when sqlstate 'Z0001' then null;
 end;
 return result;
end $$;
select is(pg_temp.review_completion('review',false,false),'complete','nonfinancial rejection completes a gap-free source receipt atomically');
select is(pg_temp.review_completion('review',false,true),'review','another unresolved document prevents source completion');
select is(pg_temp.review_completion('review',true,false),'review','reviewing a document does not erase a capture gap');
select is(pg_temp.review_completion('failed',false,false),'failed','operator decision does not bypass failed source recovery');
select is(pg_temp.review_completion('pending',false,false),'pending','operator decision cannot complete a pending worker claim');
select is(pg_temp.review_completion('processing',false,false),'processing','operator decision cannot complete a worker lease');
select is((select state from public.invoice_capture_reviews where id=(select (value#>>'{}')::uuid from capture_v where name='review')),'pending','rollback after the source decision restores the review');
select is((select state from public.source_intake where id=pg_temp.iid()),'review','rollback after the source decision restores its source receipt');
select test_set_auth_uid((select user_id from capture_org where name='a'));
select public.source_control_v1(pg_temp.cid(),'disconnect');
select throws_ok($$select public.write_invoice_capture_v1(jsonb_build_object('id',(select value#>>'{}' from capture_v where name='review'),'requestId',gen_random_uuid(),'revision',1,'action','reject'))$$,'42501',null,'current source rights enforced in final review transaction');
reset role;
select is((select state from public.invoice_capture_reviews where id=(select (value#>>'{}')::uuid from capture_v where name='review')),'pending','denied decision rolls back draft state');
insert into public.invoices(id,organization_id,vendor_name,invoice_date,file_url) values((select (value#>>'{}')::uuid from capture_v where name='review'),(select org_id from capture_org where name='a'),'Fixture Supply','2025-02-28',(select value->>'sourcePath' from capture_v where name='part'));
select test_set_auth_uid((select user_id from capture_org where name='a'));
select throws_ok($$select public.confirm_purchase_invoice_v1(jsonb_set(jsonb_set(pg_temp.confirm_input((select (value#>>'{}')::uuid from capture_v where name='review')),'{sourceHash}',to_jsonb(repeat('a',64))),'{expectedFilePath}',(select value->'sourcePath' from capture_v where name='part')))$$,'42501',null,'direct older financial RPC cannot bypass revoked source rights');
reset role;
select is((select count(*) from public.spend_events where organization_id=(select org_id from capture_org where name='a')),0::bigint,'late final-transaction guard rolls back every financial effect');
select is((select count(*) from public.inventory_changes where organization_id=(select org_id from capture_org where name='a')),0::bigint,'invoice evidence never receives stock');
select * from finish();
rollback;
