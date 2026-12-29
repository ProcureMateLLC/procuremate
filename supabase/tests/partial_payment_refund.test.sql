begin;
\ir setup.sql
\ir fixtures/purchase-confirmation-input.sql
select no_plan();
create temp table partial_orgs as select 'a' label,* from test_make_org('partial-refund-a') union all
 select 'b',* from test_make_org('partial-refund-b') union all select 'staff',* from test_make_org('partial-refund-staff');
update public.users set role='staff',organization_id=(select org_id from partial_orgs where label='a') where id=(select user_id from partial_orgs where label='staff');
create temp table partial_results(label text primary key,id uuid default gen_random_uuid(),input jsonb,receipt jsonb);
grant select on partial_orgs to authenticated;
grant all on partial_results to authenticated;
create function pg_temp.partial_command(p_label text,p_kind text,p_amount text,p_original uuid default null,p_target uuid default null,p_link text default null) returns jsonb language plpgsql as $$
declare v_id uuid; c jsonb;
begin
 select id into v_id from partial_results where label=p_label;
 c:=pg_temp.confirm_input(v_id,p_kind,p_amount);
 c:=jsonb_set(c,'{command,identity,reference}',to_jsonb(p_label));
 c:=jsonb_set(c,'{command,purchase,facts,0,originalEventId}',coalesce(to_jsonb(p_original),'null'));
 if p_target is not null then c:=jsonb_set(c,'{command,links}',jsonb_build_array(jsonb_build_object('sourceLineId','line-1','targetEventId',p_target,'amountMinor',p_link))); end if;
 return c;
end $$;
select test_set_auth_uid((select user_id from partial_orgs where label='a'));
insert into partial_results(label) values('purchase'),('payment'),('excess'),('mixed'),('remainder'),('exhausted'),('allocated');
insert into public.invoices(id,organization_id,vendor_name,invoice_date,total_amount)
 select id,public.current_organization_id(),'Fixture Supply','2025-02-28',null from partial_results;
update partial_results set input=pg_temp.partial_command(label,'verified_purchase','10000') where label='purchase';
update partial_results set receipt=public.confirm_purchase_invoice_v1(input) where label='purchase';
update partial_results set input=pg_temp.partial_command(label,'cash_settlement','12000',null,
 (select (receipt#>>'{purchase,events,0,eventId}')::uuid from partial_results where label='purchase'),'7000') where label='payment';
update partial_results set receipt=public.confirm_purchase_invoice_v1(input) where label='payment';
select is((select sum(amount_minor)::text from public.spend_evidence_allocations where allocation_basis='financial_fact'),'7000','partial payment has exactly70 allocated');
update partial_results set input=pg_temp.partial_command(label,'cash_refund','-5001',
 (select (receipt#>>'{purchase,events,0,eventId}')::uuid from partial_results where label='payment')) where label='excess';
select throws_ok($$select public.confirm_purchase_invoice_v1(input) from partial_results where label='excess'$$,
 '22023','invalid: Refund exceeds remaining unallocated payment; allocate the matching purchases explicitly','direct P05 rejects a refund beyond the unallocated portion');
select is((select count(*) from public.spend_events),2::bigint,'failed refund rolls back its cash fact');
select is((select count(*) from public.purchase_source_claims),2::bigint,'failed refund rolls back its source claim');
select is((select count(*) from public.purchase_evidence),2::bigint,'failed refund rolls back evidence');
select is((select count(*) from public.purchase_projection_outbox),2::bigint,'failed refund rolls back projection receipt');
select is((select count(*) from public.invoice_purchase_reviews),2::bigint,'failed refund leaves no successful review');
update partial_results set input=pg_temp.partial_command(label,'cash_refund','-2000',
 (select (receipt#>>'{purchase,events,0,eventId}')::uuid from partial_results where label='payment'),
 (select (receipt#>>'{purchase,events,0,eventId}')::uuid from partial_results where label='purchase'),'-1234') where label='mixed';
update partial_results set receipt=public.confirm_purchase_invoice_v1(input) where label='mixed';
select is(public.confirm_purchase_invoice_v1((select input from partial_results where label='mixed')),(select receipt from partial_results where label='mixed'),'mixed refund replay has one durable receipt');
select is((select sum(amount_minor)::text from public.spend_events where measure_kind in ('cash_settlement','cash_refund')),'10000','full20 refund changes cash');
select is((select sum(amount_minor)::text from public.spend_evidence_allocations where allocation_basis='financial_fact'),'5766','only12.34 changes purchase payment attribution');
select is((select sum(amount_minor)::text from public.spend_events where measure_kind='verified_purchase'),'10000','refund does not reverse a purchase');
update partial_results set input=pg_temp.partial_command(label,'cash_refund','-4234',
 (select (receipt#>>'{purchase,events,0,eventId}')::uuid from partial_results where label='payment')) where label='remainder';
update partial_results set receipt=public.confirm_purchase_invoice_v1(input) where label='remainder';
select is((select sum(amount_minor)::text from public.spend_events where measure_kind in ('cash_settlement','cash_refund')),'5766','exact remaining unallocated42.34 can be refunded');
update partial_results set input=pg_temp.partial_command(label,'cash_refund','-1',
 (select (receipt#>>'{purchase,events,0,eventId}')::uuid from partial_results where label='payment')) where label='exhausted';
select throws_ok($$select public.confirm_purchase_invoice_v1(input) from partial_results where label='exhausted'$$,
 '22023','invalid: Refund exceeds remaining unallocated payment; allocate the matching purchases explicitly','another unallocated cent is rejected from committed history');
update partial_results set input=pg_temp.partial_command(label,'cash_refund','-5766',
 (select (receipt#>>'{purchase,events,0,eventId}')::uuid from partial_results where label='payment'),
 (select (receipt#>>'{purchase,events,0,eventId}')::uuid from partial_results where label='purchase'),'-5766') where label='allocated';
update partial_results set receipt=public.confirm_purchase_invoice_v1(input) where label='allocated';
select is((select sum(amount_minor)::text from public.spend_events where measure_kind in ('cash_settlement','cash_refund')),'0','final allocated refund consumes remaining cash exactly');
select is((select sum(amount_minor)::text from public.spend_evidence_allocations where allocation_basis='financial_fact'),'0','purchase paid amount becomes zero only through explicit links');
select is((select count(*) from public.inventory_changes),0::bigint,'no financial refund writes stock');
select is((select count(*) from public.invoices where paid_at is not null),0::bigint,'capture does not invent paid timestamps');
select test_set_auth_uid((select user_id from partial_orgs where label='b'));
select throws_ok($$select public.confirm_purchase_invoice_v1(input) from partial_results where label='mixed'$$,'42501','forbidden: Invoice unavailable','other tenant cannot replay');
select test_set_auth_uid((select user_id from partial_orgs where label='staff'));
select throws_ok($$select public.confirm_purchase_invoice_v1(input) from partial_results where label='mixed'$$,'42501','forbidden: Purchase confirmation permission required','staff cannot confirm');
reset role;
set local role service_role;
select throws_ok($$select public.confirm_purchase_invoice_v1('{}')$$,'42501','permission denied for function confirm_purchase_invoice_v1','worker cannot impersonate operator');
reset role;
update public.role_capabilities set granted=false where role='owner' and capability='invoice.confirm';
select test_set_auth_uid((select user_id from partial_orgs where label='a'));
select throws_ok($$select public.confirm_purchase_invoice_v1(input) from partial_results where label='mixed'$$,'42501','forbidden: Purchase confirmation permission required','capability revocation fences replay');
select * from finish();
rollback;
