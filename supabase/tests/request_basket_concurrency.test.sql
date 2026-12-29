\i supabase/tests/setup.sql
create extension if not exists dblink with schema extensions;
select plan(8);
select set_config('request.jwt.claim.role','service_role',false);

-- Independent sessions must see committed fixtures to exercise the actual key lock.
insert into organizations(id,name,vertical) values('ca100000-0000-4000-8000-000000000001','Basket concurrency','other');
insert into auth.users(id,email) values('ca200000-0000-4000-8000-000000000001','basket-concurrency@example.test');
insert into users(id,organization_id,email,name,role)
  values('ca200000-0000-4000-8000-000000000001','ca100000-0000-4000-8000-000000000001','basket-concurrency@example.test','Owner','owner');
insert into locations(id,organization_id,name) values('ca300000-0000-4000-8000-000000000001','ca100000-0000-4000-8000-000000000001','Basket building');
insert into rooms(id,organization_id,location_id,name,qr_enabled)
  values('ca400000-0000-4000-8000-000000000001','ca100000-0000-4000-8000-000000000001','ca300000-0000-4000-8000-000000000001','Basket room',true);
create temporary table basket_race_receipts(worker text primary key, receipt jsonb not null);
create temporary table basket_race_backend(pid integer not null);

select extensions.dblink_connect('basket_first',format('dbname=%L port=%s',current_database(),current_setting('port')));
select extensions.dblink_connect('basket_second',format('dbname=%L port=%s',current_database(),current_setting('port')));
select extensions.dblink_exec(name,$$set request.jwt.claim.role='service_role';
  set request.jwt.claims='{"role":"service_role"}'; set role service_role; set statement_timeout='15s'$$)
  from unnest(array['basket_first','basket_second']) as name;
insert into basket_race_backend select pid from extensions.dblink('basket_second','select pg_backend_pid()') as result(pid integer);
select extensions.dblink_exec('basket_first','begin');
insert into basket_race_receipts select 'first',value::jsonb
  from extensions.dblink('basket_first',$$select public.create_request_basket_idempotent(
  'ca100000-0000-4000-8000-000000000001','ca200000-0000-4000-8000-000000000001','basket-concurrency',
  '{"fromLocationId":"ca300000-0000-4000-8000-000000000001","items":[{"productName":"Gloves","quantity":2},{"productName":"Masks","quantity":3}],"note":"Night shift"}'::jsonb,
  '[{"roomId":"ca400000-0000-4000-8000-000000000001","productKey":null,"productName":"Gloves","quantity":2},{"roomId":"ca400000-0000-4000-8000-000000000001","productKey":null,"productName":"Masks","quantity":3}]'::jsonb,
  '[]'::jsonb)$$) as result(value text);
select extensions.dblink_send_query('basket_second',$$select public.create_request_basket_idempotent(
  'ca100000-0000-4000-8000-000000000001','ca200000-0000-4000-8000-000000000001','basket-concurrency',
  '{"fromLocationId":"ca300000-0000-4000-8000-000000000001","items":[{"productName":"Gloves","quantity":2},{"productName":"Masks","quantity":3}],"note":"Night shift"}'::jsonb,
  '[{"roomId":"ca400000-0000-4000-8000-000000000001","productKey":null,"productName":"Gloves","quantity":2},{"roomId":"ca400000-0000-4000-8000-000000000001","productKey":null,"productName":"Masks","quantity":3}]'::jsonb,
  '[]'::jsonb)$$);

-- Bound scheduling grace to one second; assert the server lock, not just an
-- outstanding network call. The independent query itself is bounded to 15s.
do $$
begin
  for attempt in 1..100 loop
    perform pg_stat_clear_snapshot();
    exit when exists(select 1 from pg_stat_activity where pid=(select pid from basket_race_backend) and wait_event_type='Lock');
    perform pg_sleep(0.01);
  end loop;
end $$;
select is(extensions.dblink_is_busy('basket_second'),1,'same-key retry remains in flight while first transaction is uncommitted');
select is((select wait_event_type from pg_stat_activity where pid=(select pid from basket_race_backend)),'Lock','second session waits on the durable receipt key');
select extensions.dblink_exec('basket_first','commit');
insert into basket_race_receipts select 'second',value::jsonb
  from extensions.dblink_get_result('basket_second') as result(value text);
select * from extensions.dblink_get_result('basket_second') as result(value text);
select is((select (receipt->>'replayed')::boolean from basket_race_receipts where worker='first'),false,'winning session creates the basket');
select is((select (receipt->>'replayed')::boolean from basket_race_receipts where worker='second'),true,'waiting session receives the saved receipt');
select is((select receipt-'replayed' from basket_race_receipts where worker='second'),
  (select receipt-'replayed' from basket_race_receipts where worker='first'),'both sessions receive identical quantities, request IDs, skipped lines and note result');
select is((select count(*)::integer from stock_requests where organization_id='ca100000-0000-4000-8000-000000000001'),2,'two concurrent callers create only the two original request lines');
select is((select count(*)::integer from mobile_write_commits where organization_id='ca100000-0000-4000-8000-000000000001' and command='request_create' and request_id='basket-concurrency'),1,'one durable claim is completed');
select is((select count(*)::integer from stock_requests where organization_id='ca100000-0000-4000-8000-000000000001' and requested_by='ca200000-0000-4000-8000-000000000001' and note='Night shift'),2,'the single basket retains its caller and note');
select extensions.dblink_disconnect(name) from unnest(array['basket_first','basket_second']) as name;

delete from organizations where id='ca100000-0000-4000-8000-000000000001';
delete from auth.users where id='ca200000-0000-4000-8000-000000000001';
drop table basket_race_receipts;
drop table basket_race_backend;
select * from finish();
