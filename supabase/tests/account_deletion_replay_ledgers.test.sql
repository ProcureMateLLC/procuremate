-- Disposable pgTAP fixtures only; every write, including Auth fixture removal,
-- rolls back. This is not an account-deletion operator or production procedure.
\i supabase/tests/setup.sql
begin;
select no_plan();

do $$
declare
  v_org uuid; v_user uuid; v_other uuid; v_teammate uuid := gen_random_uuid();
  v_building uuid; v_room uuid; v_item uuid;
begin
  select org_id, user_id into v_org, v_user from test_make_org('deletion_replay');
  select user_id into v_other from test_make_org('deletion_other');
  insert into auth.users (id, email) values (v_teammate, 'deletion_teammate@example.test');
  insert into public.users (id, organization_id, email, name, role)
    values (v_teammate, v_org, 'deletion_teammate@example.test', 'Teammate', 'owner');
  insert into public.locations (organization_id, name)
    values (v_org, 'Demo building') returning id into v_building;
  insert into public.rooms (organization_id, location_id, name)
    values (v_org, v_building, 'Demo room') returning id into v_room;
  insert into public.inventory_items (organization_id, room_id, display_name, quantity_on_hand)
    values (v_org, v_room, 'Demo stock', 10) returning id into v_item;
  perform set_config('test.erasure.user', v_user::text, true);
  perform set_config('test.erasure.teammate', v_teammate::text, true);
  perform set_config('test.erasure.other', v_other::text, true);
  perform set_config('test.erasure.org', v_org::text, true);
  perform set_config('test.erasure.room', v_room::text, true);
  perform set_config('test.erasure.item', v_item::text, true);
end $$;

select test_set_auth_uid(current_setting('test.erasure.user')::uuid);
select lives_ok($$select public.commit_scan_count(
  current_setting('test.erasure.room')::uuid, 'deletion-scan',
  jsonb_build_array(jsonb_build_object('inventory_item_id', current_setting('test.erasure.item'), 'counted_quantity', 11))
)$$, 'record a real scan write before deleting its author');
select set_config('test.erasure.claim', public.mobile_write_claim('receiving_check_in', 'deletion-write')::text, true);
select public.mobile_write_complete(current_setting('test.erasure.claim')::uuid, '{"receipt":"preserve me"}'::jsonb);
select set_config('test.erasure.inflight', public.mobile_write_claim('receiving_check_in', 'deletion-inflight')::text, true);

select throws_ok($$delete from public.scan_commits$$, '42501', null, 'authenticated callers cannot remove scan replay protection');
select throws_ok($$delete from public.mobile_write_commits$$, '42501', null, 'authenticated callers cannot remove command replay protection');

set local role postgres;
select set_config('test.erasure.inventory', (select jsonb_agg(to_jsonb(i) order by id)::text from public.inventory_items i), true);
select set_config('test.erasure.scan_receipt', (select receipt::text from public.scan_commits where request_id = 'deletion-scan'), true);
select lives_ok($$delete from auth.users where id = current_setting('test.erasure.user')::uuid$$,
  'removing only the disposable Auth fixture is no longer blocked by its ledgers');
select is((select count(*)::int from auth.users where id = current_setting('test.erasure.user')::uuid), 0, 'only the requested fixture identity is removed');
select is((select count(*)::int from public.users where id = current_setting('test.erasure.user')::uuid), 0, 'its profile cascades with Auth');
select is((select count(*)::int from auth.users where id in (current_setting('test.erasure.teammate')::uuid, current_setting('test.erasure.other')::uuid)), 2, 'teammate and other tenant identities remain');
select is((select jsonb_agg(to_jsonb(i) order by id)::text from public.inventory_items i), current_setting('test.erasure.inventory'), 'every inventory row remains unchanged');
select is((select count(*)::int from public.scan_commits where request_id = 'deletion-scan' and committed_by is null), 1, 'scan key and receipt survive with no account attribution');
select is((select receipt::text from public.scan_commits where request_id = 'deletion-scan'), current_setting('test.erasure.scan_receipt'), 'scan receipt is preserved exactly');
select is((select count(*)::int from public.mobile_write_commits where request_id in ('deletion-write', 'deletion-inflight') and committed_by is null), 2, 'completed and in-flight command keys both survive');

-- Retaining an old subject claim must not retain tenant access or allow writes.
select test_set_auth_uid(current_setting('test.erasure.user')::uuid);
select is((select count(*)::int from public.scan_commits), 0, 'deleted identity cannot read scans using its old claims');
select is((select count(*)::int from public.mobile_write_commits), 0, 'deleted identity cannot read command receipts using its old claims');
select throws_ok($$select public.mobile_write_claim('receiving_check_in', 'after-deletion')$$, 'P0001', 'forbidden: organization', 'deleted identity cannot claim a new write');
select throws_ok($$select public.commit_scan_count(current_setting('test.erasure.room')::uuid, 'after-deletion', '[]'::jsonb)$$, 'P0001', 'forbidden: capability', 'deleted identity cannot commit stock');

set local role postgres;
select test_set_auth_uid(current_setting('test.erasure.teammate')::uuid);
select is(public.mobile_write_claim('receiving_check_in', 'deletion-write'), null::uuid, 'teammate retry cannot claim a completed key again');
select is(public.mobile_write_receipt('receiving_check_in', 'deletion-write'), '{"receipt":"preserve me"}'::jsonb, 'teammate receives the original command receipt');
select is(public.mobile_write_claim('receiving_check_in', 'deletion-inflight'), null::uuid, 'an in-flight orphan key also remains reserved');
select throws_ok($$select public.mobile_write_complete(current_setting('test.erasure.inflight')::uuid, '{"forged":true}'::jsonb)$$, 'P0001', 'not found: write claim', 'teammate cannot take over the removed user open claim');
select throws_ok($$select public.mobile_write_receipt('receiving_check_in', 'deletion-inflight')$$, 'P0001', 'conflict: command in flight, please retry', 'incomplete receipt fails closed instead of claiming success');
select is((public.commit_scan_count(current_setting('test.erasure.room')::uuid, 'deletion-scan',
  jsonb_build_array(jsonb_build_object('inventory_item_id', current_setting('test.erasure.item'), 'counted_quantity', 99))) ->> 'replayed')::boolean,
  true, 'reusing the scan key returns the old result even with a different submitted count');
select is((select quantity_on_hand from public.inventory_items where id = current_setting('test.erasure.item')::uuid), 11, 'retry did not overwrite the stock count');

set local role postgres;
select test_set_auth_uid(current_setting('test.erasure.other')::uuid);
select is((select count(*)::int from public.scan_commits), 0, 'another tenant cannot read the retained scan receipt');
select is((select count(*)::int from public.mobile_write_commits), 0, 'another tenant cannot read the retained command receipts');
select throws_ok($$select public.mobile_write_receipt('receiving_check_in', 'deletion-write')$$, 'P0001', 'conflict: command in flight, please retry', 'receipt RPC cannot expose another tenant retained key');
select * from finish();
rollback;
