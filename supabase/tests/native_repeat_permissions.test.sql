begin;
\ir setup.sql
\ir fixtures/purchase-confirmation-input.sql
select no_plan();
create temp table repeat_orgs as select 'a' label,* from test_make_org('native-repeat-a') union all
 select 'b',* from test_make_org('native-repeat-b') union all select 'staff',* from test_make_org('native-repeat-staff');
update public.users set role='staff',organization_id=(select org_id from repeat_orgs where label='a') where id=(select user_id from repeat_orgs where label='staff');
create temp table repeat_results(label text primary key,id uuid,input jsonb,receipt jsonb);
grant select on repeat_orgs to authenticated;
grant all on repeat_results to authenticated;
create function pg_temp.financial_create(p_id uuid,p_type text,p_amount text,p_reference text) returns jsonb language sql as $$
 select jsonb_build_object('action','create','id',p_id,'requestId',gen_random_uuid(),'revision',0,
  'sourcePath','org/'||public.current_organization_id()||'/'||p_id||'.pdf','sourceHash',encode(extensions.digest(p_id::text,'sha256'),'hex'),
  'document',jsonb_build_object('version','invoice-document-v2','authority','draft','document_type',p_type,'vendor_name','Fixture Supply',
   'invoice_date','2025-02-28','invoice_number',p_reference,'currency','USD','currency_exponent',2,'amounts',jsonb_build_object('gross',((p_amount::numeric)/100)::text),'lines',jsonb_build_array(jsonb_build_object('id','line-1','amount',((p_amount::numeric)/100)::text))))
$$;
create function pg_temp.financial_confirm(p_id uuid,p_kind text,p_amount text,p_reference text,p_original uuid default null,p_target uuid default null,p_revision integer default 1) returns jsonb language plpgsql as $$
declare c jsonb:=pg_temp.confirm_input(p_id,p_kind,p_amount)->'command';
begin
 c:=jsonb_set(c,'{identity,reference}',to_jsonb(p_reference));
 c:=jsonb_set(c,'{purchase,facts,0,originalEventId}',coalesce(to_jsonb(p_original),'null'));
 if p_target is not null then c:=jsonb_set(c,'{links}',jsonb_build_array(jsonb_build_object('sourceLineId','line-1','targetEventId',p_target,'amountMinor',p_amount))); end if;
 return jsonb_build_object('action','confirm','id',p_id,'requestId',gen_random_uuid(),'revision',p_revision,
  'document',(select document from public.invoice_capture_reviews where id=p_id),'choices','[]'::jsonb,'checkedSource',true,
  'paymentEvidenceChecked',p_kind in ('cash_settlement','cash_refund'),'linkClaimId',null,
  'sourceHash',encode(extensions.digest(p_id::text,'sha256'),'hex'),'confirmation',c);
end $$;

create temp table repeat_item as with product as (
 insert into public.canonical_items(canonical_name,vertical,category,unit_of_measure) values('Exact native repeat product','other','consumable','each') returning id
), item as (insert into public.inventory_items(organization_id,canonical_item_id,display_name,unit,quantity_on_hand)
 select org_id,product.id,'Exact native repeat product','each',30 from repeat_orgs cross join product where label='a'
 returning id,canonical_item_id) select * from item;
grant select on repeat_item to authenticated;
create function pg_temp.repeat_read() returns jsonb language sql as $$
 select public.load_repeat_purchases_v1(public.current_organization_id(),'{"start":"0001-01-01","end":"2026-10-29","timezone":"UTC","dateBasis":"purchase_business_date","amountBasis":"gross","currencyMode":"group_original","pageSize":1,"cursor":null,"filters":{"roomIds":null,"buildingIds":null,"productIds":null,"supplier":null,"category":null,"buyerId":null,"buyerScope":"all","currency":null}}')
$$;
select test_set_auth_uid((select user_id from repeat_orgs where label='a'));
insert into repeat_results select 'purchase',id,null,public.write_invoice_capture_v2(pg_temp.financial_create(id,'invoice','10000','REPEAT-1')) from (select gen_random_uuid() id) q;
update repeat_results set input=pg_temp.financial_confirm(id,'verified_purchase','10000','REPEAT-1') where label='purchase';
update repeat_results set input=jsonb_set(jsonb_set(jsonb_set(jsonb_set(input,
 '{confirmation,purchase,facts,0,inventoryItemId}',(select to_jsonb(id) from repeat_item)),
 '{confirmation,purchase,facts,0,quantity}','"24"'),'{confirmation,purchase,facts,0,unit}','"each"'),
 '{confirmation,purchase,facts,0,mapping}','{"supplier":"Fixture Supply","listingId":"repeat-12-pack","variant":"exact","listingUnit":"pack","trackingUnit":"each","numerator":"12","denominator":"1"}') where label='purchase';
update repeat_results set receipt=public.write_invoice_capture_v2(input) where label='purchase';
select is((select receipt->>'state' from repeat_results where label='purchase'),'confirmed','real native writer confirms purchase');
select is((select receipt#>>'{personalization,enabled}' from repeat_results where label='purchase'),'false','confirmation never implies recommendation consent');
select is((select receipt#>>'{personalization,available}' from repeat_results where label='purchase'),'true','confirmed own manual evidence can be explicitly authorized');
savepoint before_permission;
select public.set_purchase_review_personalization_v1((select id from repeat_results where label='purchase'),true,false,'66400000-0000-4000-8000-000000000001');
rollback to savepoint before_permission;
select is(public.load_invoice_capture_v2((select id from repeat_results where label='purchase'))#>>'{draft,personalization,enabled}','false','crash before commit leaves permission unchanged');
reset role;
select is((select count(*) from public.audit_log where target_type='purchase_personalization'),0::bigint,'crash rolls back the consent audit');
select is((select count(*) from public.invoice_capture_write_receipts where request_id='66400000-0000-4000-8000-000000000001'),0::bigint,'crash rolls back the permission receipt');
select test_set_auth_uid((select user_id from repeat_orgs where label='a'));
select is(public.set_purchase_review_personalization_v1((select id from repeat_results where label='purchase'),true,false,'66400000-0000-4000-8000-000000000001')#>>'{personalization,enabled}','true','explicit consent persists through guarded native transaction');
select is(public.set_purchase_review_personalization_v1((select id from repeat_results where label='purchase'),true,false,'66400000-0000-4000-8000-000000000001')#>>'{personalization,enabled}','true','lost response replay is safe');
select is(jsonb_array_length(pg_temp.repeat_read()->'facts'),1,'native mapped purchase enters the real profile reader after explicit consent');
select is(pg_temp.repeat_read()#>>'{facts,0,buyerId}',null::text,'uploader is never asserted as buyer');
select is(pg_temp.repeat_read()#>>'{facts,0,quantity}','24','verified exact pack quantity is retained');
reset role;
select is((select count(*) from public.audit_log where target_type='purchase_personalization'),1::bigint,'idempotent permission replay has one audit effect');
select is((select count(*) from public.spend_events),1::bigint,'consent never posts another financial fact');
select is((select count(*) from public.inventory_changes),0::bigint,'consent never changes stock');
select is((select count(*) from public.spend_events where measure_kind in ('cash_settlement','cash_refund')),0::bigint,'consent never asserts a payment');
select is(to_regprocedure('public.set_purchase_review_personalization_v1(uuid,boolean,boolean)'),null::regprocedure,'obsolete permission writer cannot bypass durable replay');
select ok(not has_function_privilege('anon','public.set_purchase_review_personalization_v1(uuid,boolean,boolean,uuid)','execute'),'anonymous cannot authorize source use');
select ok(not has_function_privilege('service_role','public.set_purchase_review_personalization_v1(uuid,boolean,boolean,uuid)','execute'),'worker cannot authorize source use');
select ok(not has_table_privilege('authenticated','public.purchase_evidence','update'),'direct evidence permission update is still denied');
select test_set_auth_uid((select user_id from repeat_orgs where label='b'));
select throws_ok($$select public.set_purchase_review_personalization_v1((select id from repeat_results where label='purchase'),false,true,gen_random_uuid())$$,'42501','forbidden: Confirmed purchase evidence unavailable','foreign tenant cannot change permission');
reset role;
select test_set_auth_uid((select user_id from repeat_orgs where label='staff'));
select throws_ok($$select public.set_purchase_review_personalization_v1((select id from repeat_results where label='purchase'),false,true,gen_random_uuid())$$,'42501',null,'staff cannot authorize or withdraw another role permission');
reset role;
select test_set_auth_uid((select user_id from repeat_orgs where label='a'));
select throws_ok($$select public.set_purchase_review_personalization_v1((select id from repeat_results where label='purchase'),false,false,'66400000-0000-4000-8000-000000000003')$$,'PT409','conflict: Recommendation permission changed; reload the review','stale conflicting choice returns a permanent conflict');
select is(public.load_invoice_capture_v2((select id from repeat_results where label='purchase'))#>>'{draft,personalization,enabled}','true','stale choice cannot withdraw the current permission');
reset role;
select is((select count(*) from public.invoice_capture_write_receipts where request_id='66400000-0000-4000-8000-000000000003'),0::bigint,'rejected choice creates no successful processing receipt');
select test_set_auth_uid((select user_id from repeat_orgs where label='a'));
select is(public.set_purchase_review_personalization_v1((select id from repeat_results where label='purchase'),false,true,gen_random_uuid())#>>'{personalization,enabled}','false','explicit withdrawal persists');
select is(public.load_invoice_capture_v2((select id from repeat_results where label='purchase'))#>>'{draft,personalization,enabled}','false','real reloaded review reflects withdrawal');
select is(public.set_purchase_review_personalization_v1((select id from repeat_results where label='purchase'),true,false,'66400000-0000-4000-8000-000000000001')#>>'{personalization,enabled}','false','late retry of the original grant cannot resurrect withdrawn permission');
select ok(not ((public.load_invoice_capture_v1((select id from repeat_results where label='purchase'))->'draft') ? 'personalization'),'legacy strict payload remains unchanged');
insert into repeat_results select 'pending',id,null,public.write_invoice_capture_v2(pg_temp.financial_create(id,'invoice','10000','REPEAT-PENDING')) from (select gen_random_uuid() id) q;
select throws_ok($$select public.set_purchase_review_personalization_v1((select id from repeat_results where label='pending'),true,false,gen_random_uuid())$$,'42501','forbidden: Confirmed purchase evidence unavailable','unconfirmed evidence cannot be authorized as purchase history');
select is(jsonb_array_length(pg_temp.repeat_read()->'facts'),0,'withdrawal removes the native profile immediately');
select public.set_purchase_review_personalization_v1((select id from repeat_results where label='purchase'),true,false,gen_random_uuid());
insert into repeat_results select 'source',public.source_connection_create_v1('{"provider":"file","purpose":"purchasing","accountKey":"repeat-file","consent":{"sourceRights":true},"ownAnalytics":true,"ownPersonalization":true}'),null,null;
reset role;
-- Sanitized source-lineage fixture. Permission controls and reads below are real SQL.
insert into public.source_intake(organization_id,connection_id,object_id,revision,payload,payload_hash,state,receipt)
 select org_id,(select id from repeat_results where label='source'),'retained-file','1','{}','fixture','complete',
 jsonb_build_object('record',(select receipt->'result' from repeat_results where label='purchase')) from repeat_orgs where label='a';
select test_set_auth_uid((select user_id from repeat_orgs where label='a'));
select is(jsonb_array_length(pg_temp.repeat_read()->'facts'),1,'authorized retained-file lineage remains eligible');
select public.source_control_v1((select id from repeat_results where label='source'),'pause');
select is(jsonb_array_length(pg_temp.repeat_read()->'facts'),1,'pause is not purpose withdrawal');
select public.source_control_v1((select id from repeat_results where label='source'),'disconnect');
select is(jsonb_array_length(pg_temp.repeat_read()->'facts'),0,'disconnect revokes current recommendation use despite old evidence snapshot');
select throws_ok($$select public.set_purchase_review_personalization_v1((select id from repeat_results where label='purchase'),true,true,gen_random_uuid())$$,'42501','forbidden: Current source recommendation rights required','retry cannot upgrade withdrawn source rights');
select is(public.set_purchase_review_personalization_v1((select id from repeat_results where label='purchase'),false,true,gen_random_uuid())#>>'{personalization,enabled}','false','withdrawal remains possible after disconnect');
reset role;
select is((select sum(amount_minor)::text from public.spend_events),'10000','source disconnect preserves verified captured spend');
select is((select quantity_on_hand from public.inventory_items where id=(select id from repeat_item)),30,'source permissions do not move physical stock');
select ok(not has_function_privilege('authenticated','public.purchase_personalization_source_allowed_v1(uuid,uuid)','execute'),'source lineage helper cannot expose private connection data');
select test_set_auth_uid((select user_id from repeat_orgs where label='a'));
select throws_ok($$select public.set_purchase_review_personalization_v1((select id from repeat_results where label='purchase'),null,false,gen_random_uuid())$$,'22023','invalid: Explicit recommendation permission required','unknown consent is not true');
reset role;
-- Native mailbox binding is checked independently of the retained-file lineage.
delete from public.source_intake where connection_id=(select id from repeat_results where label='source');
update public.source_connections set status='active',own_analytics=true,own_personalization=false where id=(select id from repeat_results where label='source');
insert into public.source_document_parts(connection_id,organization_id,object_id,source_hash,mime,source_path,review_id)
 select (select id from repeat_results where label='source'),org_id,'mail-source',repeat('b',64),'application/pdf','org/'||org_id||'/source/fixture.pdf',(select id from repeat_results where label='purchase') from repeat_orgs where label='a';
select test_set_auth_uid((select user_id from repeat_orgs where label='a'));
select throws_ok($$select public.set_purchase_review_personalization_v1((select id from repeat_results where label='purchase'),true,false,gen_random_uuid())$$,'42501','forbidden: Current source recommendation rights required','review cannot upgrade native mailbox connection purposes');
reset role;
update public.source_connections set own_personalization=true where id=(select id from repeat_results where label='source');
select test_set_auth_uid((select user_id from repeat_orgs where label='a'));
select public.set_purchase_review_personalization_v1((select id from repeat_results where label='purchase'),true,false,gen_random_uuid());
select is(jsonb_array_length(pg_temp.repeat_read()->'facts'),1,'purpose eligible native-mail lineage uses the same reader');
reset role;
update public.users set removed_at=now() where id=(select user_id from repeat_orgs where label='a');
select ok(not public.purchase_personalization_source_allowed_v1((select (receipt#>>'{result,purchase,evidenceId}')::uuid from repeat_results where label='purchase'),(select org_id from repeat_orgs where label='a')),'removed source operator invalidates recommendation permission');
select * from finish();
rollback;
