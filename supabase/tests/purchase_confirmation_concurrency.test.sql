\ir setup.sql
\ir fixtures/purchase-confirmation-input.sql
create extension if not exists dblink with schema extensions;
select no_plan();
create temp table confirmation_race_org as select * from test_make_org('confirm-race-'||gen_random_uuid()::text);
create temp table confirmation_race_invoices as
 with made as (insert into public.invoices(organization_id,vendor_name,invoice_date)
  select o.org_id,n,'2025-02-28' from confirmation_race_org o cross join unnest(array['first','duplicate','crash','match-first','match-second']) n returning id,vendor_name)
 select id,vendor_name name from made;
create temp table confirmation_race_inputs as select name,jsonb_set(pg_temp.confirm_input(id),'{sourceHash}',to_jsonb(repeat('a',64))) input
 from confirmation_race_invoices;
select extensions.dblink_connect('confirmation_first',format('dbname=%L port=%s',current_database(),current_setting('port')));
select extensions.dblink_connect('confirmation_retry',format('dbname=%L port=%s',current_database(),current_setting('port')));
select extensions.dblink_connect('confirmation_duplicate',format('dbname=%L port=%s',current_database(),current_setting('port')));
select extensions.dblink_exec('confirmation_first',format('begin; set local role authenticated; set local request.jwt.claim.sub=%L; set local request.jwt.claim.role=''authenticated''',user_id)) from confirmation_race_org;
select extensions.dblink_exec('confirmation_retry',format('set role authenticated; set request.jwt.claim.sub=%L; set request.jwt.claim.role=''authenticated''',user_id)) from confirmation_race_org;
select extensions.dblink_exec('confirmation_duplicate',format('set role authenticated; set request.jwt.claim.sub=%L; set request.jwt.claim.role=''authenticated''',user_id)) from confirmation_race_org;
create temp table confirmation_race_receipt as select receipt from extensions.dblink('confirmation_first',
 format('select public.confirm_purchase_invoice_v1(%L::jsonb)',(select input from confirmation_race_inputs where name='first'))) as r(receipt jsonb);
select is(extensions.dblink_send_query('confirmation_retry',format('select public.confirm_purchase_invoice_v1(%L::jsonb)',
 (select input from confirmation_race_inputs where name='first'))),1,'mobile retry dispatched');
select is(extensions.dblink_send_query('confirmation_duplicate',format('select public.confirm_purchase_invoice_v1(%L::jsonb)',
 (select input from confirmation_race_inputs where name='duplicate'))),1,'second file delivery dispatched');
select pg_sleep(0.1);
select is(extensions.dblink_is_busy('confirmation_retry'),1,'retry waits for transaction');
select is(extensions.dblink_is_busy('confirmation_duplicate'),1,'same file in another invoice waits for transaction');
select extensions.dblink_exec('confirmation_first','commit');
do $$ declare deadline timestamptz:=clock_timestamp()+interval '5 seconds'; begin
 while extensions.dblink_is_busy('confirmation_retry')=1 or extensions.dblink_is_busy('confirmation_duplicate')=1 loop
  if clock_timestamp()>deadline then raise exception 'Confirmation race remained blocked'; end if;
  perform pg_sleep(0.01);
 end loop;
end $$;
select is((select receipt from extensions.dblink_get_result('confirmation_retry') as r(receipt jsonb)),
 (select receipt from confirmation_race_receipt),'same invoice returns original receipt');
select is((select receipt->>'duplicateOf' from extensions.dblink_get_result('confirmation_duplicate') as r(receipt jsonb)),
 (select id::text from confirmation_race_invoices where name='first'),'same hashed file links to original purchase');
select * from extensions.dblink_get_result('confirmation_retry') as drained(receipt jsonb);
select * from extensions.dblink_get_result('confirmation_duplicate') as drained(receipt jsonb);
select is((select count(*) from public.spend_events where organization_id=(select org_id from confirmation_race_org)),1::bigint,'concurrent invoice and file retries create one fact');
select is((select count(*) from public.purchase_projection_outbox where organization_id=(select org_id from confirmation_race_org)),1::bigint,'one financial projection');
select is((select count(*) from public.invoice_purchase_reviews where organization_id=(select org_id from confirmation_race_org)),2::bigint,'both invoice deliveries retain a review receipt');

-- Different source documents arrive together with a new economic identity.
-- The waiter must see the first commit when proposing matches after its lock.
select extensions.dblink_exec('confirmation_first',format('begin; set local role authenticated; set local request.jwt.claim.sub=%L; set local request.jwt.claim.role=''authenticated''',user_id)) from confirmation_race_org;
select * from extensions.dblink('confirmation_first',format('select public.confirm_purchase_invoice_v1(%L::jsonb)',
 (select jsonb_set(pg_temp.confirm_input(id,'verified_purchase','12345'),'{command,identity,reference}','"NEW-RACE"') from confirmation_race_invoices where name='match-first'))) as r(receipt jsonb);
select is(extensions.dblink_send_query('confirmation_retry',format('select public.confirm_purchase_invoice_v1(%L::jsonb)',
 (select jsonb_set(pg_temp.confirm_input(id,'verified_purchase','12345'),'{command,identity,reference}','"NEW-RACE"') from confirmation_race_invoices where name='match-second'))),1,'distinct delivery with same economic evidence dispatched');
select pg_sleep(0.1);
select is(extensions.dblink_is_busy('confirmation_retry'),1,'economic match waits for preceding confirmation');
select extensions.dblink_exec('confirmation_first','commit');
do $$ declare deadline timestamptz:=clock_timestamp()+interval '5 seconds'; begin
 while extensions.dblink_is_busy('confirmation_retry')=1 loop
  if clock_timestamp()>deadline then raise exception 'Match remained blocked'; end if;
  perform pg_sleep(0.01);
 end loop;
end $$;
select is((select receipt->>'state' from extensions.dblink_get_result('confirmation_retry') as r(receipt jsonb)),
 'needs_review','waiter sees committed economic match and stays unposted');
select * from extensions.dblink_get_result('confirmation_retry') as drained(receipt jsonb);
select is((select count(*) from public.spend_events where organization_id=(select org_id from confirmation_race_org)),2::bigint,'different concurrent documents do not duplicate the economic purchase');

select extensions.dblink_exec('confirmation_first',format('begin; set local role authenticated; set local request.jwt.claim.sub=%L; set local request.jwt.claim.role=''authenticated''',user_id)) from confirmation_race_org;
select * from extensions.dblink('confirmation_first',format('select public.confirm_purchase_invoice_v1(%L::jsonb)',
 (select jsonb_set(jsonb_set(input,'{sourceHash}','null'),'{command,distinctPurchase}','true') from confirmation_race_inputs where name='crash'))) as r(receipt jsonb);
select extensions.dblink_disconnect('confirmation_first');
select is((select count(*) from public.invoice_purchase_reviews where invoice_id=(select id from confirmation_race_invoices where name='crash')),0::bigint,'disconnect before commit leaves no success receipt');
select is((select count(*) from public.spend_events where organization_id=(select org_id from confirmation_race_org)),2::bigint,'disconnect rolls back financial effect');
select extensions.dblink_disconnect('confirmation_retry');
select extensions.dblink_disconnect('confirmation_duplicate');
delete from public.organizations where id=(select org_id from confirmation_race_org);
delete from auth.users where id=(select user_id from confirmation_race_org);
select * from finish();
