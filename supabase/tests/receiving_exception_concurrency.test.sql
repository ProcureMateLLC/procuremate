\i supabase/tests/setup.sql
create extension if not exists dblink with schema extensions;
select plan(8);
select set_config('request.jwt.claim.role','service_role',false);

-- Committed rows let independent database sessions exercise the real row lock.
insert into organizations(id,name,vertical) values('c9100000-0000-4000-8000-000000000001','Receiving race','other');
insert into auth.users(id,email) values('c9200000-0000-4000-8000-000000000001','receiving-race@example.test');
insert into users(id,organization_id,email,name,role) values('c9200000-0000-4000-8000-000000000001',
  'c9100000-0000-4000-8000-000000000001','receiving-race@example.test','Owner','owner');
insert into canonical_items(id,canonical_name,vertical,category) values('c9300000-0000-4000-8000-000000000001','Race gloves','other','ppe');
insert into inventory_items(id,organization_id,canonical_item_id,display_name,quantity_on_hand,room_id) values(
  'c9400000-0000-4000-8000-000000000001','c9100000-0000-4000-8000-000000000001',
  'c9300000-0000-4000-8000-000000000001','Race gloves',5,ensure_unassigned_room('c9100000-0000-4000-8000-000000000001'));
insert into vendors(id,organization_id,name) values('c9500000-0000-4000-8000-000000000001','c9100000-0000-4000-8000-000000000001','Race supplier');
insert into recommendations(id,organization_id,inventory_item_id,suggested_vendor_id,suggested_unit_price,suggested_landed_cost,kind,why,status,expected_qty) values(
  'c9600000-0000-4000-8000-000000000001','c9100000-0000-4000-8000-000000000001','c9400000-0000-4000-8000-000000000001',
  'c9500000-0000-4000-8000-000000000001',1,1,'exact_match','Race test','awaiting_receipt',10);

select extensions.dblink_connect('receive_first',format('dbname=%L port=%s',current_database(),current_setting('port')));
select extensions.dblink_connect('receive_second',format('dbname=%L port=%s',current_database(),current_setting('port')));
select extensions.dblink_exec(name,$$set request.jwt.claim.sub='c9200000-0000-4000-8000-000000000001';
  set request.jwt.claim.role='authenticated'; set role authenticated; set statement_timeout='15s'$$)
  from unnest(array['receive_first','receive_second']) as name;
select extensions.dblink_exec('receive_first','begin');
select * from extensions.dblink('receive_first',$$select receive_delivery_exception('c9600000-0000-4000-8000-000000000001','partial',7,0,'Short','race-exception')$$) as result(value text);
select extensions.dblink_send_query('receive_second',$$select receive_matched_delivery('c9600000-0000-4000-8000-000000000001',10,
  'c9400000-0000-4000-8000-000000000001',null,null,null,true,'{"kind":"user_confirmed","ref_id":null}',null,10,'match')$$);
select pg_sleep(0.1);
select is(extensions.dblink_is_busy('receive_second'),1,'normal receiving waits for the exception transaction');
select extensions.dblink_exec('receive_first','commit');
select * from extensions.dblink_get_result('receive_second',false) as result(value text);
select matches(extensions.dblink_error_message('receive_second'),'no longer awaiting receipt','normal loser refuses terminal order before stocking');
select * from extensions.dblink_get_result('receive_second',false) as result(value text);
select is((select sum(quantity_on_hand)::integer from inventory_items where organization_id='c9100000-0000-4000-8000-000000000001'),12,'only seven usable exception units land');
select is((select count(*)::integer from delivery_exceptions where organization_id='c9100000-0000-4000-8000-000000000001'),1,'only one exception is recorded');

-- Reverse the winner with a fresh awaiting state for the second contention.
update recommendations set status='awaiting_receipt' where id='c9600000-0000-4000-8000-000000000001';
select extensions.dblink_exec('receive_first','begin');
select * from extensions.dblink('receive_first',$$select receive_matched_delivery('c9600000-0000-4000-8000-000000000001',4,
  'c9400000-0000-4000-8000-000000000001',null,null,null,false,'{"kind":"user_confirmed","ref_id":null}',null,10,'short')$$) as result(value text);
select extensions.dblink_send_query('receive_second',$$select receive_delivery_exception('c9600000-0000-4000-8000-000000000001','partial',7,0,'Short','race-loser')$$);
select pg_sleep(0.1);
select is(extensions.dblink_is_busy('receive_second'),1,'exception receiving waits for normal receiving transaction');
select extensions.dblink_exec('receive_first','commit');
select * from extensions.dblink_get_result('receive_second',false) as result(value text);
select matches(extensions.dblink_error_message('receive_second'),'no longer awaiting receipt','exception loser refuses terminal order');
select is((select sum(quantity_on_hand)::integer from inventory_items where organization_id='c9100000-0000-4000-8000-000000000001'),16,'only four normal units land in the second race');
select is((select count(*)::integer from mobile_write_commits where request_id='race-loser'),0,'losing exception rolls back its claim');
select extensions.dblink_disconnect(name) from unnest(array['receive_first','receive_second']) as name;
delete from organizations where id='c9100000-0000-4000-8000-000000000001';
delete from auth.users where id='c9200000-0000-4000-8000-000000000001';
delete from canonical_items where id='c9300000-0000-4000-8000-000000000001';
select * from finish();
