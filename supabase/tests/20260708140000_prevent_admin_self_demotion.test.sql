\i supabase/tests/setup.sql
begin;
select plan(3);

-- One org with an owner (the actor) and a manager (a second admin to demote).
do $$
declare v_org uuid; v_owner uuid; v_mgr uuid;
begin
  set local role postgres;
  select org_id, user_id into v_org, v_owner from test_make_org('selfdemote');
  v_mgr := gen_random_uuid();
  insert into auth.users
    (id, email, created_at, updated_at, raw_app_meta_data, raw_user_meta_data, is_super_admin, encrypted_password)
    values (v_mgr, 'sd_mgr@example.test', now(), now(), '{}'::jsonb, '{}'::jsonb, false, '');
  insert into users (id, organization_id, email, name, role)
    values (v_mgr, v_org, 'sd_mgr@example.test', 'M', 'manager');
  perform set_config('test.owner', v_owner::text, true);
  perform set_config('test.mgr', v_mgr::text, true);
  perform test_set_auth_uid(v_owner);
end $$;

-- An admin CAN demote another admin to staff.
select lives_ok(
  $$ update users set role = 'staff' where id = current_setting('test.mgr')::uuid $$,
  'an admin can demote another admin to staff'
);
select is(
  (select role from users where id = current_setting('test.mgr')::uuid)::text,
  'staff',
  'the other member is now staff'
);

-- An admin CANNOT demote themselves to staff — RLS WITH CHECK blocks it, so the
-- org can never be stranded with zero administrators (42501 = RLS violation).
select throws_ok(
  $$ update users set role = 'staff' where id = current_setting('test.owner')::uuid $$,
  '42501',
  null,
  'an admin cannot self-demote to staff (self-lockout enforced by RLS)'
);

select * from finish();
rollback;
