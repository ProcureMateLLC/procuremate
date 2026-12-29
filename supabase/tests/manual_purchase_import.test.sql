begin;
\ir setup.sql
select no_plan();
create temp table import_orgs as select 'a' name,* from test_make_org('import-a') union all select 'b',* from test_make_org('import-b') union all select 'staff',* from test_make_org('import-staff');
update public.users set role='staff',organization_id=(select org_id from import_orgs where name='a') where id=(select user_id from import_orgs where name='staff');
create temp table import_results(name text primary key,input jsonb,receipt jsonb);
grant select on import_orgs to authenticated;
grant all on import_results to authenticated;
create function pg_temp.import_input(p_id text,p_kind text default 'purchase',p_amount text default '10000') returns jsonb language sql as $$
 select jsonb_build_object('version','manual-purchase-import-v1','namespace','maintenance',
 'record',jsonb_build_object('id',p_id,'kind',p_kind,'date','2025-02-28','supplier','Repair shop','currency','USD','exponent',2,'amountMinor',p_amount,
 'reference',null,'description','Non-stock repair','category',null,'relatedRecordId',null),
 'review',jsonb_build_object('distinctPurchase',false,'linkClaimId',null,'originalEventId',null,'paymentTargetId',null,'ownPersonalization',false))
$$;
select ok(not has_function_privilege('anon','public.import_purchase_record_v1(jsonb)','execute'),'anonymous cannot import');
select ok(not has_function_privilege('service_role','public.import_purchase_record_v1(jsonb)','execute'),'no arbitrary-tenant service role import');
select ok(not has_function_privilege('authenticated','public.import_purchase_record_v1(jsonb)','execute'),'file posting is not exposed before P14 authorization exists');
select ok(not exists (
 select 1 from pg_proc p, lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
 where p.oid='public.import_purchase_record_v1(jsonb)'::regprocedure and a.grantee=0 and a.privilege_type='EXECUTE'
),'PUBLIC does not inherit file posting access');
select test_set_auth_uid((select user_id from import_orgs where name='a'));
select throws_ok($$select public.import_purchase_record_v1(pg_temp.import_input('unretained'))$$,'42501','permission denied for function import_purchase_record_v1','even an owner cannot bypass retained-file rights by calling the RPC');
select is((select count(*) from public.spend_events),0::bigint,'denied direct RPC creates no financial facts');
select is((select count(*) from public.invoices),0::bigint,'denied direct RPC creates no invoice projection');
select is((select count(*) from public.inventory_changes),0::bigint,'denied direct RPC creates no stock changes');
select ok(has_function_privilege('authenticated','public.confirm_purchase_invoice_v1(jsonb)','execute'),'ordinary native purchase review remains callable');
reset role;
-- Test the existing financial primitive independently of P14. This explicit
-- fixture grant is rolled back below; it is not a production source adapter or
-- proof that retained-file authorization/receipt posting is integrated.
grant execute on function public.import_purchase_record_v1(jsonb) to authenticated;
select test_set_auth_uid((select user_id from import_orgs where name='a'));
insert into import_results select 'bill',i,public.import_purchase_record_v1(i) from (select pg_temp.import_input('bill') i) q;
select is((select receipt->>'state' from import_results where name='bill'),'confirmed','valid non-stock expense posts');
select is(public.import_purchase_record_v1((select input from import_results where name='bill')),(select receipt from import_results where name='bill'),'overlap and retry return original receipt');
select is((select count(*) from public.spend_events),1::bigint,'replay creates only one financial fact');
select is((select count(*) from public.inventory_items),0::bigint,'non-stock expense creates no inventory');
select is((select amount_minor::text from public.spend_events),'10000','exact gross persisted');
select is((select business_date::text from public.spend_events),'2025-02-28','old original business date preserved');
select ok((select category is null and buyer_user_id is null and canonical_item_id is null and inventory_item_id is null and exact_quantity is null from public.spend_events),'unknown attribution and quantity stay null');
select is(public.import_purchase_record_v1(pg_temp.import_input('duplicate-evidence'))->>'state','needs_review','equal supplier/date/amount requires explicit matching');
insert into import_results select 'linked',i,public.import_purchase_record_v1(i) from (select jsonb_set(pg_temp.import_input('duplicate-evidence'),'{review,linkClaimId}',(select receipt#>'{purchase,claimId}' from import_results where name='bill')) i) q;
select is((select receipt->>'state' from import_results where name='linked'),'linked','second evidence links existing purchase');
select is(public.import_purchase_record_v1((select input from import_results where name='linked')),(select receipt from import_results where name='linked'),'linked evidence retry is stable');
select is((select count(*) from public.spend_events),1::bigint,'linked evidence adds no spend');
select throws_ok($$select public.import_purchase_record_v1(jsonb_set((select input from import_results where name='bill'),'{record,amountMinor}','"1"'))$$,'23505','conflict: Stable imported record changed','changed stable record refused');
select throws_ok($$select public.import_purchase_record_v1(jsonb_set((select input from import_results where name='linked'),'{record,description}','"Changed source"'))$$,'23505','conflict: Stable imported record changed','linked record changes cannot silently overwrite evidence');
insert into import_results select 'payment',i,public.import_purchase_record_v1(i) from (select jsonb_set(pg_temp.import_input('payment','payment','8000'),'{review,paymentTargetId}',(select receipt#>'{purchase,events,0,eventId}' from import_results where name='bill')) i) q;
select is((select receipt->>'state' from import_results where name='payment'),'confirmed','payment linked to existing purchase');
select is(public.import_purchase_record_v1((select input from import_results where name='payment')),(select receipt from import_results where name='payment'),'payment retry does not repeat allocation');
select is((select count(*) from public.spend_events where measure_kind='verified_purchase'),1::bigint,'payment is not a second purchase');
select is((select sum(amount_minor)::text from public.spend_evidence_allocations where allocation_basis='financial_fact'),'8000','payment allocates exact amount once');
insert into import_results select 'credit',i,public.import_purchase_record_v1(i) from (select jsonb_set(pg_temp.import_input('credit','credit','-2000'),'{review,originalEventId}',(select receipt#>'{purchase,events,0,eventId}' from import_results where name='bill')) i) q;
insert into import_results select 'refund',i,public.import_purchase_record_v1(i) from (select jsonb_set(jsonb_set(pg_temp.import_input('refund','refund','-1000'),'{review,originalEventId}',(select receipt#>'{purchase,events,0,eventId}' from import_results where name='payment')),'{review,paymentTargetId}',(select receipt#>'{purchase,events,0,eventId}' from import_results where name='bill')) i) q;
select is((select sum(amount_minor)::text from public.spend_events where measure_kind in ('verified_purchase','supplier_credit')),'8000','purchase minus credit reconciles');
select is((select sum(amount_minor)::text from public.spend_events where measure_kind in ('cash_settlement','cash_refund')),'7000','payments minus refunds remain separate');
select is((select sum(amount_minor)::text from public.spend_evidence_allocations where allocation_basis='financial_fact'),'7000','cash allocations reconcile after refund');
select throws_ok($$select public.import_purchase_record_v1(pg_temp.import_input('transfer','transfer'))$$,'22023','invalid: Exact classified financial record required','transfer cannot post supplier spend');
select throws_ok($$select public.import_purchase_record_v1(pg_temp.import_input('sale','customer_sale'))$$,'22023','invalid: Exact classified financial record required','consumer sale cannot post supplier spend');
select throws_ok($$select public.import_purchase_record_v1(pg_temp.import_input('credit-missing','credit','-1'))$$,'42501','forbidden: Original financial fact unavailable','credit cannot guess original');
select throws_ok($$select public.import_purchase_record_v1(jsonb_set(pg_temp.import_input('overpaid','payment','9000'),'{review,paymentTargetId}',(select receipt#>'{purchase,events,0,eventId}' from import_results where name='bill')))$$,'22023','invalid: Allocation exceeds remaining target amount','overpayment refused atomically');
select is((select count(*) from public.spend_events),4::bigint,'late failure leaves no fifth financial fact');
select is((select count(*) from public.invoices),5::bigint,'late failure also rolls back invoice projection');
select is((select count(*) from public.inventory_changes),0::bigint,'financial import never writes stock');
insert into import_results select 'payment-copy',i,public.import_purchase_record_v1(i) from (select jsonb_set(pg_temp.import_input('payment-copy','payment','8000'),'{review,paymentTargetId}',(select receipt#>'{purchase,events,0,eventId}' from import_results where name='bill')) i) q;
select is((select receipt->>'state' from import_results where name='payment-copy'),'needs_review','equal-date amount payment is held for explicit matching, never silently merged');
update import_results set input=jsonb_set(input,'{review,linkClaimId}',(select receipt#>'{purchase,claimId}' from import_results where name='payment')) where name='payment-copy';
update import_results set receipt=public.import_purchase_record_v1(input) where name='payment-copy';
select is((select receipt->>'state' from import_results where name='payment-copy'),'linked','existing file consumer links repeated payment evidence');
select is((select count(*) from public.spend_events where measure_kind='cash_settlement'),1::bigint,'payment copies cannot multiply payment facts');
reset role;
select test_set_auth_uid((select user_id from import_orgs where name='b'));
select is((select count(*) from public.spend_events),0::bigint,'foreign org cannot read facts');
select throws_ok($$select public.import_purchase_record_v1(jsonb_set(pg_temp.import_input('foreign','credit','-1'),'{review,originalEventId}',(select receipt#>'{purchase,events,0,eventId}' from import_results where name='bill')))$$,'42501','forbidden: Original financial fact unavailable','foreign amendment denied');
select is(public.import_purchase_record_v1(pg_temp.import_input('bill'))->>'state','confirmed','same record ID in another tenant is separate');
reset role;
select test_set_auth_uid((select user_id from import_orgs where name='staff'));
select throws_ok($$select public.import_purchase_record_v1(pg_temp.import_input('staff'))$$,'42501','forbidden: Purchase review permission required','staff denied');
reset role;
select * from finish();
rollback;
