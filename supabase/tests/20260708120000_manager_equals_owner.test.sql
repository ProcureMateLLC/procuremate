\i supabase/tests/setup.sql
begin;
select plan(3);

-- One org with an active manager and a soft-removed manager.
do $$
declare v_org uuid; v_owner uuid; v_mgr uuid; v_removed uuid;
begin
  set local role postgres;
  select org_id, user_id into v_org, v_owner from test_make_org('mgreqowner');
  v_mgr := gen_random_uuid();
  insert into auth.users
    (id, email, created_at, updated_at, raw_app_meta_data, raw_user_meta_data, is_super_admin, encrypted_password)
    values (v_mgr, 'meo_mgr@example.test', now(), now(), '{}'::jsonb, '{}'::jsonb, false, '');
  insert into users (id, organization_id, email, name, role)
    values (v_mgr, v_org, 'meo_mgr@example.test', 'M', 'manager');
  v_removed := gen_random_uuid();
  insert into auth.users
    (id, email, created_at, updated_at, raw_app_meta_data, raw_user_meta_data, is_super_admin, encrypted_password)
    values (v_removed, 'meo_rem@example.test', now(), now(), '{}'::jsonb, '{}'::jsonb, false, '');
  insert into users (id, organization_id, email, name, role, removed_at)
    values (v_removed, v_org, 'meo_rem@example.test', 'R', 'manager', now());
  perform set_config('test.mgr', v_mgr::text, true);
  perform set_config('test.removed', v_removed::text, true);
end $$;

-- An active manager now counts as an admin (manager == owner).
do $$ begin perform test_set_auth_uid(current_setting('test.mgr')::uuid); end $$;
select is(is_owner_or_manager(), true, 'an active manager counts as an admin');

-- A manager can create an invitation (RPC was owner-only before this migration).
select isnt(
  (select create_invitation('meo_invitee@example.test', 'staff'::user_role_t)),
  null,
  'a manager can create an invitation'
);

-- A soft-removed manager does NOT count as an admin (hardened is_owner_or_manager).
do $$ begin perform test_set_auth_uid(current_setting('test.removed')::uuid); end $$;
select is(is_owner_or_manager(), false, 'a soft-removed manager does NOT count as an admin');

select * from finish();
rollback;
