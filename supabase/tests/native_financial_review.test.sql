begin;
\ir setup.sql
\ir fixtures/purchase-confirmation-input.sql
select no_plan();
create temp table financial_orgs as select 'a' label,* from test_make_org('financial-review-a') union all
 select 'b',* from test_make_org('financial-review-b') union all select 'staff',* from test_make_org('financial-review-staff');
update public.users set role='staff',organization_id=(select org_id from financial_orgs where label='a') where id=(select user_id from financial_orgs where label='staff');
create temp table financial_results(label text primary key,id uuid,input jsonb,receipt jsonb);
grant select on financial_orgs to authenticated;
grant all on financial_results to authenticated;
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
select ok(not has_function_privilege('anon','public.load_purchase_review_targets_v1(uuid,text,text,uuid,uuid[])','execute'),'anonymous cannot enumerate financial originals');
select ok(not has_function_privilege('service_role','public.load_purchase_review_targets_v1(uuid,text,text,uuid,uuid[])','execute'),'worker cannot impersonate financial operator');
select ok(not has_function_privilege('authenticated','public.purchase_financial_candidates_v1(jsonb,text)','execute'),'matching helper is private');
select test_set_auth_uid((select user_id from financial_orgs where label='a'));
insert into financial_results select 'purchase',id,null,public.write_invoice_capture_v1(pg_temp.financial_create(id,'invoice','10000','BILL-1')) from (select gen_random_uuid() id) q;
update financial_results set input=pg_temp.financial_confirm(id,'verified_purchase','10000','BILL-1') where label='purchase';
update financial_results set receipt=public.write_invoice_capture_v1(input) where label='purchase';
select is((select receipt->>'state' from financial_results where label='purchase'),'confirmed','native purchase posts through existing protected writer');
select is(jsonb_array_length(public.load_purchase_review_targets_v1((select id from financial_results where label='purchase'),'verified_purchase')->'targets'),1,'real authorized target reader returns existing purchase');
select is(jsonb_array_length(public.load_purchase_review_targets_v1((select id from financial_results where label='purchase'),'verified_purchase','unmatched')->'targets'),0,'genuine unmatched search is empty');
select throws_ok($$select public.load_purchase_review_targets_v1((select id from financial_results where label='purchase'),null,'',null,array[gen_random_uuid()])$$,'42501','forbidden: Original financial fact unavailable','forged original is not accepted');
insert into financial_results select 'credit',id,null,public.write_invoice_capture_v1(pg_temp.financial_create(id,'credit_note','-2000','CR-1')) from (select gen_random_uuid() id) q;
update financial_results set input=pg_temp.financial_confirm(id,'supplier_credit','-2000','CR-1',(select (receipt#>>'{result,purchase,events,0,eventId}')::uuid from financial_results where label='purchase')) where label='credit';
select throws_ok($$select public.write_invoice_capture_v1(jsonb_set(jsonb_set(input,'{document,currency_exponent}','99999999999'),'{confirmation,identity,exponent}','99999999999')) from financial_results where label='credit'$$,'22023','invalid: Bounded exact financial identity required','direct SQL rejects an overflowing exponent before arithmetic');
select throws_ok($$select public.write_invoice_capture_v1(jsonb_set(input,'{confirmation,identity,grossMinor}','"Infinity"')) from financial_results where label='credit'$$,'22023','invalid: Bounded exact financial identity required','direct SQL rejects non-finite money before arithmetic');
select throws_ok($$select public.write_invoice_capture_v1(jsonb_set(input,'{confirmation,purchase,facts,0,originalEventId}','null')) from financial_results where label='credit'$$,'22023','Credit or revision must link its original financial fact','direct RPC cannot post unlinked credit');
select throws_ok($$select public.write_invoice_capture_v1(jsonb_set(input,'{document,amounts,gross}','"-1.00"')) from financial_results where label='credit'$$,'22023','invalid: Financial lines must reconcile to the original document amount','direct RPC cannot detach the financial amount from the reviewed document');
update financial_results set receipt=public.write_invoice_capture_v1(input) where label='credit';
select is((select receipt->>'state' from financial_results where label='credit'),'confirmed','native credit is a separate original-linked fact');
select is(public.write_invoice_capture_v1((select input from financial_results where label='credit')),(select receipt from financial_results where label='credit'),'lost credit response returns exact committed receipt');
insert into financial_results select 'payment',id,null,public.write_invoice_capture_v1(pg_temp.financial_create(id,'statement','7000','PAY-1')) from (select gen_random_uuid() id) q;
update financial_results set input=pg_temp.financial_confirm(id,'cash_settlement','7000','PAY-1',null,(select (receipt#>>'{result,purchase,events,0,eventId}')::uuid from financial_results where label='purchase')) where label='payment';
select throws_ok($$select public.write_invoice_capture_v1(jsonb_set(input,'{paymentEvidenceChecked}','false')) from financial_results where label='payment'$$,'22023','invalid: Explicit financial document and payment evidence required','statement balance is not payment authority');
select is((select state from public.invoice_capture_reviews where id=(select id from financial_results where label='payment')),'pending','failed confirmation rolls back capture state');
update financial_results set receipt=public.write_invoice_capture_v1(input) where label='payment';
select is((select receipt->>'state' from financial_results where label='payment'),'confirmed','partial payment is independently persisted');
select is(public.load_invoice_capture_v1((select id from financial_results where label='payment'))#>'{draft,paymentEvidenceChecked}','true'::jsonb,'payment evidence acknowledgment survives reload');
insert into financial_results select 'refund',id,null,public.write_invoice_capture_v1(pg_temp.financial_create(id,'statement','-1000','REF-1')) from (select gen_random_uuid() id) q;
update financial_results set input=pg_temp.financial_confirm(id,'cash_refund','-1000','REF-1',
 (select (receipt#>>'{result,purchase,events,0,eventId}')::uuid from financial_results where label='payment'),
 (select (receipt#>>'{result,purchase,events,0,eventId}')::uuid from financial_results where label='purchase')) where label='refund';
update financial_results set receipt=public.write_invoice_capture_v1(input) where label='refund';
select is((select receipt->>'state' from financial_results where label='refund'),'confirmed','cash refund reverses its actual payment allocation');
insert into financial_results select 'copy',id,null,public.write_invoice_capture_v1(pg_temp.financial_create(id,'credit_note','-2000','CR-1')) from (select gen_random_uuid() id) q;
update financial_results set input=pg_temp.financial_confirm(id,'supplier_credit','-2000','CR-1',(select (receipt#>>'{result,purchase,events,0,eventId}')::uuid from financial_results where label='purchase')) where label='copy';
update financial_results set receipt=public.write_invoice_capture_v1(input) where label='copy';
select is((select receipt->>'state' from financial_results where label='copy'),'needs_review','different document with same credit identity requires a decision');
update financial_results set input=jsonb_set(jsonb_set(input,'{revision}','2'),'{requestId}',to_jsonb(gen_random_uuid())) ||
 jsonb_build_object('linkClaimId',(select receipt#>'{result,purchase,claimId}' from financial_results where label='credit')) where label='copy';
update financial_results set receipt=public.write_invoice_capture_v1(input) where label='copy';
select is((select receipt->>'state' from financial_results where label='copy'),'linked','explicit duplicate credit evidence links without another credit');
select is((select count(*) from public.spend_events where measure_kind='verified_purchase'),1::bigint,'all evidence still describes one purchase');
select is((select count(*) from public.spend_events where measure_kind='supplier_credit'),1::bigint,'credit counts once across repeated documents');
select is((select sum(amount_minor)::text from public.spend_events where measure_kind in ('cash_settlement','cash_refund')),'6000','paid amount and refund remain independent from captured purchase spend');
select is((select count(*) from public.inventory_changes),0::bigint,'financial confirmation never receives or returns stock');
select public.post_purchase_evidence_v1(jsonb_set(jsonb_set(pg_temp.purchase_input('financial-page-'||n),'{facts,0,vendorName}','"Fixture Supply"'),'{facts,0,itemName}','"Pagination fixture"')) from generate_series(1,51) n;
insert into financial_results(label,id,receipt) select 'page',gen_random_uuid(),public.load_purchase_review_targets_v1((select id from financial_results where label='purchase'),'verified_purchase','Pagination fixture');
select is((select jsonb_array_length(receipt->'targets') from financial_results where label='page'),50,'financial reader returns a bounded first page');
select is(jsonb_array_length(public.load_purchase_review_targets_v1((select id from financial_results where label='purchase'),'verified_purchase','Pagination fixture',(select (receipt->>'next')::uuid from financial_results where label='page'))->'targets'),1,'remaining financial target is discoverable without silent truncation');
select throws_ok($$select public.load_purchase_review_targets_v1((select id from financial_results where label='purchase'),'verified_purchase',repeat('x',101))$$,'22023','invalid: Bounded financial search required','financial search work is bounded');
-- Real recorded order, then the native capture allocation consumer. No producer double.
reset role;
with made as (
 insert into public.invoices(organization_id,vendor_name,invoice_date)
 values((select org_id from financial_orgs where label='a'),'Other supplier','2025-02-28') returning id
) insert into financial_results(label,id) select 'order',id from made;
select test_set_auth_uid((select user_id from financial_orgs where label='a'));
update financial_results set input=jsonb_set(jsonb_set(pg_temp.confirm_input(id,'order_commitment','15000'),'{command,identity,supplier}','"Other supplier"'),'{command,purchase,facts,0,vendorName}','"Other supplier"') where label='order';
update financial_results set receipt=public.confirm_purchase_invoice_v1(input) where label='order';
insert into financial_results select 'bad-order',id,null,public.write_invoice_capture_v1(pg_temp.financial_create(id,'invoice','10000','BILL-ORDER')) from (select gen_random_uuid() id) q;
update financial_results set input=jsonb_set(pg_temp.financial_confirm(id,'verified_purchase','10000','BILL-ORDER',null,(select (receipt#>>'{purchase,events,0,eventId}')::uuid from financial_results where label='order')),'{confirmation,distinctPurchase}','true') where label='bad-order';
select throws_ok($$select public.write_invoice_capture_v1(input) from financial_results where label='bad-order'$$,'22023','invalid: Order allocation supplier must match','direct capture SQL cannot allocate to another supplier order');
select is((select state from public.invoice_capture_reviews where id=(select id from financial_results where label='bad-order')),'pending','failed order allocation rolls back the purchase and capture decision');
reset role;
create temp table order_products(id uuid, item uuid);
with made as (insert into public.canonical_items(canonical_name,vertical,category)
 values('Exact order product A','other','other'),('Different order product B','other','other') returning id)
 insert into order_products(id) select id from made;
with made as (insert into public.inventory_items(organization_id,canonical_item_id,display_name,unit,quantity_on_hand,room_id)
 select o.org_id,p.id,'Order product','bottle',0,public.ensure_unassigned_room(o.org_id)
 from order_products p cross join financial_orgs o where o.label='a' returning id,canonical_item_id)
 update order_products p set item=m.id from made m where m.canonical_item_id=p.id;
grant select on order_products to authenticated;
with made as (insert into public.invoices(organization_id,vendor_name,invoice_date)
 values((select org_id from financial_orgs where label='a'),'Fixture Supply','2025-02-28') returning id)
 insert into financial_results(label,id) select 'known-order',id from made;
select test_set_auth_uid((select user_id from financial_orgs where label='a'));
update financial_results set input=jsonb_set(jsonb_set(jsonb_set(pg_temp.confirm_input(id,'order_commitment','15000'),'{command,identity,reference}','"ORDER-KNOWN"'),
 '{command,purchase,facts,0,inventoryItemId}',to_jsonb((select item from order_products order by item limit 1))),'{command,purchase,facts,0,unit}','"bottle"') where label='known-order';
update financial_results set receipt=public.confirm_purchase_invoice_v1(input) where label='known-order';
select is(public.load_purchase_review_targets_v1((select id from financial_results where label='bad-order'),'order_commitment','ORDER-KNOWN')#>>'{targets,0,reference}','ORDER-KNOWN','recorded order reference is searchable from its actual retained confirmation');
update financial_results set input=jsonb_set(input,'{confirmation,links,0,targetEventId}',(select receipt#>'{purchase,events,0,eventId}' from financial_results where label='known-order')) where label='bad-order';
select throws_ok($$select public.write_invoice_capture_v1(input) from financial_results where label='bad-order'$$,'22023','invalid: Order allocation exact product and unit must match','unallocated invoice cannot silently match a known product');
update financial_results set input=jsonb_set(jsonb_set(input,'{confirmation,purchase,facts,0,inventoryItemId}',to_jsonb((select item from order_products order by item desc limit 1))),'{confirmation,purchase,facts,0,unit}','"bottle"') where label='bad-order';
select throws_ok($$select public.write_invoice_capture_v1(input) from financial_results where label='bad-order'$$,'22023','invalid: Order allocation exact product and unit must match','different known variants cannot fulfill the same order');
update financial_results set input=jsonb_set(input,'{confirmation,purchase,facts,0,inventoryItemId}',to_jsonb((select item from order_products order by item limit 1))) where label='bad-order';
update financial_results set receipt=public.write_invoice_capture_v1(input) where label='bad-order';
select is((select receipt->>'state' from financial_results where label='bad-order'),'confirmed','exact known product allocation uses the existing atomic financial writer');
select is((select (e.amount_minor-coalesce(sum(a.amount_minor),0))::text from public.spend_events e
 left join public.spend_evidence_allocations a on a.related_event_id=e.id and a.allocation_basis='financial_fact'
 where e.id=(select (receipt#>>'{purchase,events,0,eventId}')::uuid from financial_results where label='known-order') group by e.id),'5000','native partial invoice leaves exact remaining commitment');
insert into financial_results select 'other-supplier-payment',id,null,public.write_invoice_capture_v1(jsonb_set(pg_temp.financial_create(id,'statement','1000','OTHER-PAY'),'{document,vendor_name}','"Other supplier"')) from (select gen_random_uuid() id) q;
update financial_results set input=jsonb_set(jsonb_set(pg_temp.financial_confirm(id,'cash_settlement','1000','OTHER-PAY',null,(select (receipt#>>'{result,purchase,events,0,eventId}')::uuid from financial_results where label='purchase')),
 '{confirmation,identity,supplier}','"Other supplier"'),'{confirmation,purchase,facts,0,vendorName}','"Other supplier"') where label='other-supplier-payment';
select throws_ok($$select public.write_invoice_capture_v1(input) from financial_results where label='other-supplier-payment'$$,'22023','invalid: Financial allocation supplier must match','direct payment confirmation cannot mark another supplier purchase paid');
select test_set_auth_uid((select user_id from financial_orgs where label='b'));
select throws_ok($$select public.load_purchase_review_targets_v1((select id from financial_results where label='purchase'),'verified_purchase')$$,'42501','forbidden: Review unavailable','foreign tenant cannot search a private review');
select throws_ok($$select public.write_invoice_capture_v1(input) from financial_results where label='credit'$$,'42501','forbidden: Review unavailable','foreign tenant cannot replay committed credit');
select test_set_auth_uid((select user_id from financial_orgs where label='staff'));
select throws_ok($$select public.load_purchase_review_targets_v1((select id from financial_results where label='purchase'),'verified_purchase')$$,'42501','forbidden: Purchase review permission required','staff cannot enumerate originals');
reset role;
update public.role_capabilities set granted=false where role='owner' and capability='invoice.confirm';
select test_set_auth_uid((select user_id from financial_orgs where label='a'));
select throws_ok($$select public.load_purchase_review_targets_v1((select id from financial_results where label='purchase'),'verified_purchase')$$,'42501','forbidden: Purchase review permission required','live capability revocation fences financial reader');
select * from finish();
rollback;
