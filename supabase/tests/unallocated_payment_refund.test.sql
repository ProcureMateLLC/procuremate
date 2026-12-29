begin;
\ir setup.sql
\ir fixtures/purchasing-evidence-input.sql
select no_plan();
create temp table refund_orgs as select 'a' label,* from test_make_org('unallocated-refund-a') union all
 select 'b',* from test_make_org('unallocated-refund-b') union all select 'staff',* from test_make_org('unallocated-refund-staff');
update public.users set role='staff',organization_id=(select org_id from refund_orgs where label='a') where id=(select user_id from refund_orgs where label='staff');
create temp table refund_results(label text primary key,input jsonb,receipt jsonb);
grant select on refund_orgs to authenticated;
grant all on refund_results to authenticated;
create function pg_temp.cash(p_object text,p_amount text,p_original uuid default null,p_kind text default 'cash_settlement') returns jsonb language sql as $$
 select jsonb_set(jsonb_set(jsonb_set(jsonb_set(jsonb_set(jsonb_set(jsonb_set(pg_temp.purchase_input(p_object),
 '{evidence,documentType}','"payment_statement"'),'{facts,0,measureKind}',to_jsonb(p_kind)),
 '{facts,0,amountBasis}','"cash"'),'{facts,0,money,amountMinor}',to_jsonb(p_amount)),
 '{facts,0,allocations,0,amountMinor}',to_jsonb(p_amount)),
 '{facts,0,originalEventId}',coalesce(to_jsonb(p_original),'null')), '{facts,0,itemName}','"Unallocated cash"')
$$;
select test_set_auth_uid((select user_id from refund_orgs where label='a'));
insert into refund_results values('payment',pg_temp.cash('unallocated-payment','7000'),null);
update refund_results set receipt=public.post_purchase_evidence_v1(input) where label='payment';
insert into refund_results select 'refund',pg_temp.cash('refund-1','-2000',(receipt#>>'{events,0,eventId}')::uuid,'cash_refund'),null from refund_results where label='payment';
update refund_results set receipt=public.post_purchase_evidence_v1(input) where label='refund';
select is(public.post_purchase_evidence_v1((select input from refund_results where label='refund')),(select receipt from refund_results where label='refund'),'exact refund replay preserves the original receipt');
select is((select count(*) from public.spend_events),2::bigint,'replay creates no extra payment or refund');
select is((select count(*) from public.spend_evidence_allocations where allocation_basis='financial_fact'),0::bigint,'unallocated refund invents no purchase allocation');
select is((select count(*) from public.inventory_changes),0::bigint,'cash refund has no stock effect');
insert into refund_results select 'excess',pg_temp.cash('refund-too-much','-5001',(receipt#>>'{events,0,eventId}')::uuid,'cash_refund'),null from refund_results where label='payment';
select throws_ok($$select public.post_purchase_evidence_v1(input) from refund_results where label='excess'$$,'22023','Cash refunds exceed the original payment','direct authenticated P02 cannot exceed cumulative cash');
select is((select count(*) from public.purchase_source_claims where economic_object_id='refund-too-much'),0::bigint,'failed refund rolls back its claim');
select is((select count(*) from public.purchase_evidence),2::bigint,'failed refund rolls back its evidence');
select is((select count(*) from public.purchase_projection_outbox),2::bigint,'failed refund rolls back its projection receipt');
select throws_ok($$select public.post_purchase_evidence_v1(pg_temp.cash('bad-correction','-5001',(receipt#>>'{events,0,eventId}')::uuid)) from refund_results where label='payment'$$,'22023','Cash refunds exceed the original payment','later cash correction cannot invalidate an existing refund');
insert into refund_results select 'correction',pg_temp.cash('cash-correction','-1000',(receipt#>>'{events,0,eventId}')::uuid),null from refund_results where label='payment';
update refund_results set receipt=public.post_purchase_evidence_v1(input) where label='correction';
select throws_ok($$select public.post_purchase_evidence_v1(pg_temp.cash('corrected-excess','-4001',(receipt#>>'{events,0,eventId}')::uuid,'cash_refund')) from refund_results where label='payment'$$,'22023','Cash refunds exceed the original payment','refund honors prior cash correction');
select throws_ok($$select public.post_purchase_evidence_v1(pg_temp.cash('negative-original','-1',(receipt#>>'{events,0,eventId}')::uuid,'cash_refund')) from refund_results where label='correction'$$,'22023','Cash refunds exceed the original payment','negative cash amendment cannot be treated as money paid');
insert into refund_results select 'final',pg_temp.cash('refund-final','-4000',(receipt#>>'{events,0,eventId}')::uuid,'cash_refund'),null from refund_results where label='payment';
update refund_results set receipt=public.post_purchase_evidence_v1(input) where label='final';
select is((select sum(amount_minor)::text from public.spend_events),'0','exact remaining refund is accepted without a guessed purchase');
select throws_ok($$select public.post_purchase_evidence_v1(pg_temp.cash('after-exhausted','-1',(receipt#>>'{events,0,eventId}')::uuid,'cash_refund')) from refund_results where label='payment'$$,'22023','Cash refunds exceed the original payment','exhausted payment rejects another refund');
select test_set_auth_uid((select user_id from refund_orgs where label='b'));
select throws_ok($$select public.post_purchase_evidence_v1(input) from refund_results where label='refund'$$,'42501','Original purchase reference unavailable','foreign tenant cannot refund or replay another tenant payment');
select test_set_auth_uid((select user_id from refund_orgs where label='staff'));
select throws_ok($$select public.post_purchase_evidence_v1(input) from refund_results where label='refund'$$,'42501','Purchase confirmation permission required','staff cannot post cash');
reset role;
set local role service_role;
select throws_ok($$select public.post_purchase_evidence_v1('{}')$$,'42501','permission denied for function post_purchase_evidence_v1','worker cannot bypass operator authorization');
reset role;
update public.role_capabilities set granted=false where role='owner' and capability='invoice.confirm';
select test_set_auth_uid((select user_id from refund_orgs where label='a'));
select throws_ok($$select public.post_purchase_evidence_v1(input) from refund_results where label='refund'$$,'42501','Purchase confirmation permission required','revoked capability fences even committed replay');
select * from finish();
rollback;
