\ir setup.sql
\ir fixtures/purchasing-evidence-input.sql
create extension if not exists dblink with schema extensions;
select plan(7);

-- Committed synthetic tenant: separate sessions must see the same actor.
create temp table purchase_race_org as select * from test_make_org('purchase-race-' || gen_random_uuid()::text);
select extensions.dblink_connect('purchase_first', format('dbname=%L port=%s', current_database(), current_setting('port')));
select extensions.dblink_connect('purchase_retry', format('dbname=%L port=%s', current_database(), current_setting('port')));
select extensions.dblink_exec('purchase_first', format(
  'begin; set local role authenticated; set local request.jwt.claim.sub = %L; set local request.jwt.claim.role = ''authenticated''', user_id))
  from purchase_race_org;
select extensions.dblink_exec('purchase_retry', format(
  'set role authenticated; set request.jwt.claim.sub = %L; set request.jwt.claim.role = ''authenticated''', user_id))
  from purchase_race_org;
create temp table purchase_race_receipt as select receipt from extensions.dblink('purchase_first',
  format('select public.post_purchase_evidence_v1(%L::jsonb)', pg_temp.purchase_input('concurrent')))
  as r(receipt jsonb);
select is(extensions.dblink_send_query('purchase_retry',
  format('select public.post_purchase_evidence_v1(%L::jsonb)', pg_temp.purchase_input('concurrent'))), 1, 'concurrent retry dispatched');
select pg_sleep(0.1);
select is(extensions.dblink_is_busy('purchase_retry'), 1, 'retry waits for uncommitted financial claim');
select extensions.dblink_exec('purchase_first', 'commit');
do $$ declare deadline timestamptz := clock_timestamp() + interval '5 seconds'; begin
  while extensions.dblink_is_busy('purchase_retry') = 1 loop
    if clock_timestamp() > deadline then raise exception 'Purchase replay remained blocked'; end if;
    perform pg_sleep(0.01);
  end loop;
end $$;
select is((select receipt from extensions.dblink_get_result('purchase_retry') as r(receipt jsonb)),
  (select receipt from purchase_race_receipt), 'concurrent retry returns the original receipt');
select * from extensions.dblink_get_result('purchase_retry') as drained(receipt jsonb);
select is((select count(*) from public.spend_events where organization_id=(select org_id from purchase_race_org)),
  1::bigint, 'concurrent submissions post one financial fact');
select is((select count(*) from public.purchase_projection_outbox where organization_id=(select org_id from purchase_race_org)),
  1::bigint, 'concurrent submissions enqueue one projection');

select extensions.dblink_exec('purchase_first', format(
  'begin; set local role authenticated; set local request.jwt.claim.sub = %L; set local request.jwt.claim.role = ''authenticated''', user_id))
  from purchase_race_org;
select * from extensions.dblink('purchase_first',
  format('select public.post_purchase_evidence_v1(%L::jsonb)', pg_temp.purchase_input('connection-lost')))
  as r(receipt jsonb);
-- Disconnect before COMMIT models process/connection failure, not a mocked exception.
select extensions.dblink_disconnect('purchase_first');
select is((select count(*) from public.purchase_source_claims where organization_id=(select org_id from purchase_race_org)
  and economic_object_id='connection-lost'), 0::bigint, 'connection loss leaves no partial claim');
select is((select count(*) from public.spend_events where organization_id=(select org_id from purchase_race_org)),
  1::bigint, 'connection loss leaves no partial financial fact');
select extensions.dblink_disconnect('purchase_retry');
delete from public.organizations where id=(select org_id from purchase_race_org);
delete from auth.users where id=(select user_id from purchase_race_org);
select * from finish();
