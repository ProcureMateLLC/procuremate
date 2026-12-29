begin;
\ir setup.sql
\ir fixtures/purchase-confirmation-input.sql
select no_plan();
create temp table cancel_orgs as select 'a' label,* from test_make_org('cancel-a') union all
 select 'b',* from test_make_org('cancel-b') union all select 'staff',* from test_make_org('cancel-staff');
update public.users set role='staff',organization_id=(select org_id from cancel_orgs where label='a') where id=(select user_id from cancel_orgs where label='staff');
create temp table cancel_results(label text primary key,id uuid,input jsonb,receipt jsonb);
grant select on cancel_orgs to authenticated;
grant all on cancel_results to authenticated;
create function pg_temp.cancel_create(p_id uuid,p_amount text,p_type text default 'unknown') returns jsonb language sql as $$
 select jsonb_build_object('action','create','id',p_id,'requestId',gen_random_uuid(),'revision',0,
  'sourcePath','org/'||public.current_organization_id()||'/'||p_id||'.pdf','sourceHash',encode(extensions.digest(p_id::text,'sha256'),'hex'),
  'document',jsonb_build_object('version','invoice-document-v2','authority','draft','document_type',p_type,'vendor_name','Fixture Supply',
   'invoice_date','2025-02-28','invoice_number',p_id::text,'currency','USD','currency_exponent',2,
   'amounts',jsonb_build_object('gross',((p_amount::numeric)/100)::text),'lines',jsonb_build_array(jsonb_build_object('id','line-1','amount',((p_amount::numeric)/100)::text))))
$$;
create function pg_temp.cancel_confirm(p_id uuid,p_amount text,p_purpose text,p_original uuid default null) returns jsonb language plpgsql as $$
declare c jsonb:=pg_temp.confirm_input(p_id,case when p_purpose='financial_document' then 'verified_purchase' else 'order_commitment' end,p_amount)->'command';
begin
 c:=jsonb_set(c,'{identity,reference}',to_jsonb(p_id::text));
 if p_purpose='cancellation' then
  c:=jsonb_set(jsonb_set(jsonb_set(c,'{purchase,facts,0,originalEventId}',coalesce(to_jsonb(p_original),'null')),'{purchase,facts,0,quantity}','null'),'{purchase,facts,0,allocations,0,quantity}','null');
 end if;
 return jsonb_build_object('action','confirm','id',p_id,'requestId',gen_random_uuid(),'revision',1,
  'document',(select document from public.invoice_capture_reviews where id=p_id),'choices','[]'::jsonb,'checkedSource',true,
  'purpose',p_purpose,'linkClaimId',null,'sourceHash',encode(extensions.digest(p_id::text,'sha256'),'hex'),'confirmation',c);
end $$;
select ok(not has_function_privilege('service_role','public.write_invoice_capture_v2(jsonb)','execute'),'privileged worker cannot confirm cancellation evidence');
select ok(not has_function_privilege('anon','public.write_invoice_capture_v2(jsonb)','execute'),'anonymous caller cannot confirm cancellation evidence');
select test_set_auth_uid((select user_id from cancel_orgs where label='a'));
insert into cancel_results select 'order',id,null,public.write_invoice_capture_v2(pg_temp.cancel_create(id,'15000')) from (select gen_random_uuid() id) q;
update cancel_results set input=pg_temp.cancel_confirm(id,'15000','order_confirmation') where label='order';
update cancel_results set receipt=public.write_invoice_capture_v2(input) where label='order';
insert into cancel_results select 'purchase',id,null,public.write_invoice_capture_v2(pg_temp.cancel_create(id,'10000','invoice')) from (select gen_random_uuid() id) q;
update cancel_results set input=jsonb_set(pg_temp.cancel_confirm(id,'10000','financial_document'),'{confirmation,links}',jsonb_build_array(jsonb_build_object('sourceLineId','line-1',
 'targetEventId',(select receipt#>'{result,purchase,events,0,eventId}' from cancel_results where label='order'),'amountMinor','10000'))) where label='purchase';
update cancel_results set receipt=public.write_invoice_capture_v2(input) where label='purchase';
insert into cancel_results select 'cancel',id,null,public.write_invoice_capture_v2(pg_temp.cancel_create(id,'-2000')) from (select gen_random_uuid() id) q;
update cancel_results set input=pg_temp.cancel_confirm(id,'-2000','cancellation',(select (receipt#>>'{result,purchase,events,0,eventId}')::uuid from cancel_results where label='order')) where label='cancel';
select throws_ok($$select public.write_invoice_capture_v2(jsonb_set(input,'{checkedSource}','false')) from cancel_results where label='cancel'$$,'22023','invalid: Review the original document before confirming','classification is not source acknowledgment');
select throws_ok($$select public.write_invoice_capture_v2(jsonb_set(input,'{confirmation,purchase,facts,0,originalEventId}','null')) from cancel_results where label='cancel'$$,'22023','invalid: Cancellation requires a negative amount linked to its original order','direct API cannot omit the original order');
select throws_ok($$select public.write_invoice_capture_v2(jsonb_set(input,'{confirmation,purchase,facts,0,originalEventId}',(select receipt#>'{result,purchase,events,0,eventId}' from cancel_results where label='purchase'))) from cancel_results where label='cancel'$$,'22023','invalid: Cancellation requires a negative amount linked to its original order','a cancellation cannot reverse a purchase');
select throws_ok($$select public.write_invoice_capture_v2(jsonb_set(input,'{confirmation,purchase,facts,0,quantity}','"1"')) from cancel_results where label='cancel'$$,'22023','invalid: Cancellation requires a negative amount linked to its original order','cancellation cannot carry a received quantity');
update cancel_results set receipt=public.write_invoice_capture_v2(input) where label='cancel';
select is((select receipt->>'state' from cancel_results where label='cancel'),'confirmed','checked cancellation records a real order amendment');
select is(public.write_invoice_capture_v2((select input from cancel_results where label='cancel')),(select receipt from cancel_results where label='cancel'),'lost response returns the same durable receipt');
select is(public.load_invoice_capture_v2((select id from cancel_results where label='cancel'))#>>'{draft,purpose}','cancellation','cancellation purpose survives reload');
select is((select sum(amount_minor)::text from public.spend_events where measure_kind='order_commitment'),'13000','150 commitment minus 20 cancellation remains 130 before purchase allocations');
select is((select sum(amount_minor)::text from public.spend_events where measure_kind='verified_purchase'),'10000','purchase remains a separate fact');
select is((select count(*) from public.spend_events where measure_kind in ('cash_settlement','cash_refund','supplier_credit')),0::bigint,'cancellation supplies no payment or credit evidence');
select is((select count(*) from public.inventory_changes),0::bigint,'cancellation changes no stock');
select is((select count(*) from public.invoices where paid_at is not null),0::bigint,'cancellation does not mark any invoice paid');
insert into cancel_results select 'copy',id,null,public.write_invoice_capture_v2(pg_temp.cancel_create(id,'-2000')) from (select gen_random_uuid() id) q;
update cancel_results set input=pg_temp.cancel_confirm(id,'-2000','cancellation',(select (receipt#>>'{result,purchase,events,0,eventId}')::uuid from cancel_results where label='order')) where label='copy';
update cancel_results set receipt=public.write_invoice_capture_v2(input) where label='copy';
select is((select receipt->>'state' from cancel_results where label='copy'),'needs_review','second document with the same economic cancellation requires a decision');
update cancel_results set input=input || jsonb_build_object('revision',2,'requestId',gen_random_uuid(),'linkClaimId',(select receipt#>'{result,purchase,claimId}' from cancel_results where label='cancel')) where label='copy';
update cancel_results set receipt=public.write_invoice_capture_v2(input) where label='copy';
select is((select receipt->>'state' from cancel_results where label='copy'),'linked','same-order duplicate evidence links without another cancellation');
select is((select count(*) from public.spend_events where measure_kind='order_commitment' and amount_minor<0),1::bigint,'duplicate documents do not multiply cancellations');
insert into cancel_results select 'other-order',id,null,public.write_invoice_capture_v2(pg_temp.cancel_create(id,'20000')) from (select gen_random_uuid() id) q;
update cancel_results set input=pg_temp.cancel_confirm(id,'20000','order_confirmation') where label='other-order';
update cancel_results set receipt=public.write_invoice_capture_v2(input) where label='other-order';
insert into cancel_results select 'wrong-copy',id,null,public.write_invoice_capture_v2(pg_temp.cancel_create(id,'-2000')) from (select gen_random_uuid() id) q;
update cancel_results set input=pg_temp.cancel_confirm(id,'-2000','cancellation',(select (receipt#>>'{result,purchase,events,0,eventId}')::uuid from cancel_results where label='other-order')) || jsonb_build_object('linkClaimId',(select receipt#>'{result,purchase,claimId}' from cancel_results where label='cancel')) where label='wrong-copy';
select throws_ok($$select public.write_invoice_capture_v2(input) from cancel_results where label='wrong-copy'$$,'22023','invalid: Duplicate cancellation must match the same original order amounts','duplicate linking cannot detach cancellation evidence from its selected original order');
-- A direct P02 call must enforce the same bound, not just the UI or review writer.
insert into cancel_results select 'excess',id,null,public.write_invoice_capture_v2(pg_temp.cancel_create(id,'-4000')) from (select gen_random_uuid() id) q;
update cancel_results set input=pg_temp.cancel_confirm(id,'-4000','cancellation',(select (receipt#>>'{result,purchase,events,0,eventId}')::uuid from cancel_results where label='order')) where label='excess';
select throws_ok($$select public.write_invoice_capture_v2(input) from cancel_results where label='excess'$$,'22023','invalid: Cancellation exceeds remaining order commitment','40 cannot cancel the remaining 30');
select throws_ok($$select public.post_purchase_evidence_v1(jsonb_set(input#>'{confirmation,purchase}','{evidence,invoiceId}','null')) from cancel_results where label='excess'$$,'22023','invalid: Cancellation exceeds remaining order commitment','direct P02 cannot bypass allocated order balance');
select is((select state from public.invoice_capture_reviews where id=(select id from cancel_results where label='excess')),'pending','failed cancellation retains pending review');
select is((select count(*) from public.purchase_source_claims where economic_object_id='invoice:'||(select id from cancel_results where label='excess')),0::bigint,'failed bound rolls back source claim and effects');
-- Correct an order in one revision: compensation may temporarily fall below allocations.
insert into cancel_results(label,id,input) select 'revision',gen_random_uuid(),jsonb_set(jsonb_set(input#>'{confirmation,purchase}','{source,revision}','"2"'),'{facts}',jsonb_build_array(
 jsonb_set(jsonb_set(jsonb_set(jsonb_set(input#>'{confirmation,purchase,facts,0}','{originalEventId}',receipt#>'{result,purchase,events,0,eventId}'),'{money,amountMinor}','"-15000"'),'{allocations,0,amountMinor}','"-15000"'),'{lineId}','"reverse"'),
 jsonb_set(jsonb_set(jsonb_set(jsonb_set(input#>'{confirmation,purchase,facts,0}','{originalEventId}',receipt#>'{result,purchase,events,0,eventId}'),'{money,amountMinor}','"16000"'),'{allocations,0,amountMinor}','"16000"'),'{lineId}','"replacement"')))
 from cancel_results where label='order';
update cancel_results set receipt=public.post_purchase_evidence_v1(input) where label='revision';
select is((select sum(amount_minor)::text from public.spend_events where measure_kind='order_commitment'),'34000','atomic reverse-and-replace revision is checked at its final balance, including independent order');
select is(public.post_purchase_evidence_v1((select input from cancel_results where label='revision')),(select receipt from cancel_results where label='revision'),'source revision retry remains idempotent');
-- A later invoice is bounded by the amended order, even with enough original face value.
insert into cancel_results select 'late',id,null,public.write_invoice_capture_v2(pg_temp.cancel_create(id,'5000','invoice')) from (select gen_random_uuid() id) q;
update cancel_results set input=jsonb_set(pg_temp.cancel_confirm(id,'5000','financial_document'),'{confirmation,links}',jsonb_build_array(jsonb_build_object('sourceLineId','line-1',
 'targetEventId',(select receipt#>'{result,purchase,events,0,eventId}' from cancel_results where label='order'),'amountMinor','5000'))) where label='late';
select throws_ok($$select public.write_invoice_capture_v2(input) from cancel_results where label='late'$$,'22023','invalid: Allocation exceeds remaining target amount','late invoice cannot consume a cancelled commitment');
select is((select count(*) from public.spend_events where measure_kind='verified_purchase'),1::bigint,'late allocation failure leaves no new purchase');
select test_set_auth_uid((select user_id from cancel_orgs where label='b'));
select throws_ok($$select public.write_invoice_capture_v2(input) from cancel_results where label='cancel'$$,'42501','forbidden: Review unavailable','other tenant cannot replay a cancellation');
select throws_ok($$select public.load_invoice_capture_v2((select id from cancel_results where label='cancel'))$$,'42501','forbidden: Review unavailable','other tenant cannot read cancellation evidence');
select test_set_auth_uid((select user_id from cancel_orgs where label='staff'));
select throws_ok($$select public.write_invoice_capture_v2(input) from cancel_results where label='excess'$$,'42501','forbidden: Purchase review permission required','staff cannot cancel commitments');
reset role;
select is((select count(*) from public.invoice_capture_write_receipts where review_id=(select id from cancel_results where label='excess')),1::bigint,'failure preserves only the create receipt, never a success receipt');
select * from finish();
rollback;
