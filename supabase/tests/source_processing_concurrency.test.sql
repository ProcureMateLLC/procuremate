\ir setup.sql
create extension if not exists dblink with schema extensions;
select no_plan();
create temp table source_race_org as select * from test_make_org('source-race-'||gen_random_uuid()::text);
create temp table source_race_connection(id uuid);
grant all on source_race_connection to authenticated;
begin;
select test_set_auth_uid((select user_id from source_race_org));
insert into source_race_connection select public.source_connection_create_v1('{"provider":"file","purpose":"purchasing","accountKey":"race","consent":{"retained":true},"ownAnalytics":true,"ownPersonalization":false}');
commit;
select extensions.dblink_connect('source_first',format('dbname=%L port=%s',current_database(),current_setting('port')));
select extensions.dblink_connect('source_second',format('dbname=%L port=%s',current_database(),current_setting('port')));
select extensions.dblink_exec('source_first','begin; set local role service_role; set local request.jwt.claim.role=''service_role''');
select extensions.dblink_exec('source_second','set role service_role; set request.jwt.claim.role=''service_role''');
create temp table source_race_lease as select receipt from extensions.dblink('source_first',
 format('select public.source_worker_lease_v1(%L,''file'')',(select id from source_race_connection))) as r(receipt jsonb);
select is(extensions.dblink_send_query('source_second',format('select public.source_worker_lease_v1(%L,''file'')',
 (select id from source_race_connection))),1,'competing real worker dispatched');
select pg_sleep(0.1);
select is(extensions.dblink_is_busy('source_second'),1,'worker waits for the connection transaction');
select extensions.dblink_exec('source_first','commit');
do $$ declare deadline timestamptz:=clock_timestamp()+interval '5 seconds'; begin
 while extensions.dblink_is_busy('source_second')=1 loop
  if clock_timestamp()>deadline then raise exception 'Source race remained blocked'; end if;
  perform pg_sleep(0.01);
 end loop;
end $$;
select is((select receipt from extensions.dblink_get_result('source_second') as r(receipt jsonb)),null::jsonb,'only one concurrent worker acquires the lease');
select * from extensions.dblink_get_result('source_second') as drained(receipt jsonb);
create temp table source_race_page as select jsonb_build_array(jsonb_build_object('objectId','bill','revision','1','deliveryId','webhook-1','effectiveAt',null,'payload',jsonb_build_object('amountMinor','1234'))) objects;
select extensions.dblink_exec('source_first','begin; set local role service_role; set local request.jwt.claim.role=''service_role''');
select * from extensions.dblink('source_first',format('select public.source_accept_page_v1(%L,%L,0,%L,%L)',
 (select id from source_race_connection),(select receipt->>'token' from source_race_lease),'{"cursor":"one"}',(select objects from source_race_page))) as r(receipt jsonb);
select extensions.dblink_disconnect('source_first');
select is((select count(*) from public.source_intake where connection_id=(select id from source_race_connection)),0::bigint,'actual worker disconnect before commit rolls back acceptance');
select is((select checkpoint_version from public.source_connections where id=(select id from source_race_connection)),0::bigint,'crashed transaction cannot advance its checkpoint');
-- Simulate expiry of the committed lease, then recover with another worker.
update public.source_connections set lease_until=clock_timestamp()-interval '1 second' where id=(select id from source_race_connection);
update source_race_lease set receipt=(select receipt from extensions.dblink('source_second',format('select public.source_worker_lease_v1(%L,''file'')',
 (select id from source_race_connection))) as r(receipt jsonb));
select * from extensions.dblink('source_second',format('select public.source_accept_page_v1(%L,%L,0,%L,%L)',
 (select id from source_race_connection),(select receipt->>'token' from source_race_lease),'{"cursor":"one"}',(select objects from source_race_page))) as r(receipt jsonb);
select extensions.dblink_disconnect('source_second');
select is((select count(*) from public.source_intake where connection_id=(select id from source_race_connection)),1::bigint,'disconnect after commit preserves acknowledged object');
select is((select checkpoint_version from public.source_connections where id=(select id from source_race_connection)),1::bigint,'object and checkpoint commit together');
select is((select count(*) from public.spend_events where organization_id=(select org_id from source_race_org)),0::bigint,'durable source acceptance does not invent a financial effect');
delete from public.source_deliveries where connection_id=(select id from source_race_connection);
delete from public.source_intake where connection_id=(select id from source_race_connection);
delete from public.source_connections where id=(select id from source_race_connection);
delete from public.organizations where id=(select org_id from source_race_org);
delete from auth.users where id=(select user_id from source_race_org);
select * from finish();
