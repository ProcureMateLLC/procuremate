\i supabase/tests/setup.sql
begin;
select plan(20);

do $$
declare
  v_org uuid; v_owner uuid; v_other_org uuid; v_other_owner uuid;
begin
  select org_id, user_id into v_org, v_owner from test_make_org('atomic_locations_a');
  select org_id, user_id into v_other_org, v_other_owner from test_make_org('atomic_locations_b');
  perform set_config('test.loc.org', v_org::text, true);
  perform set_config('test.loc.owner', v_owner::text, true);
  perform set_config('test.loc.other_owner', v_other_owner::text, true);
end $$;

select ok(not has_function_privilege('anon', 'public.create_mobile_location(text,text,text,uuid,text)', 'execute'), 'anonymous users cannot create locations');
select test_set_auth_uid(current_setting('test.loc.owner')::uuid);
select lives_ok($$select public.create_mobile_location('building_create', 'North', 'building-1')$$, 'creates a building');
select is((select count(*)::integer from public.locations where name = 'North'), 1, 'exactly one building exists');
select is(public.create_mobile_location('building_create', 'North', 'building-1'), public.mobile_write_receipt('building_create', 'building-1'), 'replay returns original receipt');
select is((select count(*)::integer from public.locations where name = 'North'), 1, 'replay creates no duplicate');
select throws_ok($$select public.create_mobile_location('building_create', 'South', 'building-1')$$, 'P0001', 'conflict: this request already created a different location', 'changed payload cannot reuse a key');
select set_config('test.loc.building', public.mobile_write_receipt('building_create', 'building-1')->>'id', true);
select lives_ok($$select public.create_mobile_location('room_create', 'Supply room', 'room-1', current_setting('test.loc.building')::uuid)$$, 'creates a room through the existing writer');
select is(public.create_mobile_location('room_create', 'Supply room', 'room-1', current_setting('test.loc.building')::uuid), public.mobile_write_receipt('room_create', 'room-1'), 'room replay returns original receipt');
select is((select count(*)::integer from public.rooms where name = 'Supply room'), 1, 'room replay creates no duplicate');

select test_set_auth_uid(current_setting('test.loc.other_owner')::uuid);
select throws_ok($$select public.create_mobile_location('room_create', 'Foreign room', 'foreign-room', current_setting('test.loc.building')::uuid)$$, 'P0001', 'forbidden: location not found in org', 'cross-tenant building is refused');
select is((select count(*)::integer from public.mobile_write_commits where request_id = 'foreign-room'), 0, 'refused cross-tenant request leaves no claim');
select lives_ok($$select public.create_mobile_location('building_create', 'North', 'building-1')$$, 'another tenant may use the same request identity');
select isnt(public.mobile_write_receipt('building_create', 'building-1')->>'id', current_setting('test.loc.building'), 'another tenant receives its own location');

reset role;
update public.users set role = 'staff' where id = current_setting('test.loc.other_owner')::uuid;
select test_set_auth_uid(current_setting('test.loc.other_owner')::uuid);
select throws_ok($$select public.create_mobile_location('building_create', 'North', 'building-1')$$, 'P0001', 'forbidden: only a manager can change locations', 'staff cannot create or replay after demotion');

-- Force failure after the underlying create succeeds but before its receipt is
-- completed. Both the location and claim must roll back in the same transaction.
reset role;
create function public.test_fail_location_completion() returns trigger language plpgsql as $$
begin
  if new.request_id = 'completion-fails' and new.completed_at is not null then
    raise exception 'test completion failure';
  end if;
  return new;
end $$;
create trigger test_location_completion_failure before update on public.mobile_write_commits
  for each row execute function public.test_fail_location_completion();
select test_set_auth_uid(current_setting('test.loc.owner')::uuid);
select throws_ok($$select public.create_mobile_location('building_create', 'Rollback building', 'completion-fails')$$, 'P0001', 'test completion failure', 'completion failure aborts the whole command');
select is((select count(*)::integer from public.locations where name = 'Rollback building'), 0, 'completion failure rolls back the created building');
select is((select count(*)::integer from public.mobile_write_commits where request_id = 'completion-fails'), 0, 'completion failure rolls back the claim');
reset role;
drop trigger test_location_completion_failure on public.mobile_write_commits;
select test_set_auth_uid(current_setting('test.loc.owner')::uuid);
select lives_ok($$select public.create_mobile_location('building_create', 'Rollback building', 'completion-fails')$$, 'failed transaction identity can be retried successfully');
select throws_ok($$select public.create_mobile_location('room_create', 'Unassigned', 'reserved-room', current_setting('test.loc.building')::uuid)$$, 'P0001', 'invalid: "Unassigned" is a reserved room name', 'preserves the existing reserved-name rule');
select is((select count(*)::integer from public.mobile_write_commits where request_id = 'reserved-room'), 0, 'reserved-name refusal rolls back its claim');
select * from finish();
rollback;
