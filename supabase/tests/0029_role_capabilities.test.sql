\i supabase/tests/setup.sql
begin;
select plan(7);

select has_table('public', 'role_capabilities', 'role_capabilities exists');
select has_table('public', 'org_settings', 'org_settings exists');
select has_function('public', 'role_has_capability', ARRAY['uuid','text'], 'role_has_capability fn present');
select has_function('public', 'org_setting', ARRAY['uuid','text'], 'org_setting fn present');

-- Seeded permissively for MVP: an owner can do everything in the seed list.
-- role_has_capability only answers for the caller (p_user = auth.uid()), so set
-- the JWT claim to this user before asking — mirrors how every real caller
-- invokes it. Role stays postgres so the role_capabilities/users updates below run.
do $$ declare v_org uuid; v_user uuid;
begin
  select org_id, user_id into v_org, v_user from test_make_org('CapTest');
  perform set_config('request.jwt.claim.sub', v_user::text, true);
  perform set_config('request.jwt.claims',
    json_build_object('sub', v_user, 'role', 'authenticated')::text, true);
end $$;

select is(
  role_has_capability((select id from users where email='CapTest@example.test'), 'inventory.create'),
  true,
  'owner has inventory.create'
);

-- Q1 simulation: revoke staff inventory.soft_remove, recheck
update role_capabilities set granted = false where role = 'staff' and capability = 'inventory.soft_remove';
update users set role = 'staff' where email = 'CapTest@example.test';
select is(
  role_has_capability((select id from users where email='CapTest@example.test'), 'inventory.soft_remove'),
  false,
  'staff loses inventory.soft_remove after data-only Q1 update'
);

-- org_setting returns a jsonb value
do $$ declare v_org uuid;
begin
  v_org := (select organization_id from users where email='CapTest@example.test');
  insert into org_settings (organization_id, key, value)
    values (v_org, 'vision.confidence_high_threshold', '0.85'::jsonb)
    on conflict (organization_id, key) do update set value = excluded.value;
end $$;
select is(
  (select (org_setting((select organization_id from users where email='CapTest@example.test'), 'vision.confidence_high_threshold'))::text),
  '0.85',
  'org_setting returns stored value'
);

select * from finish();
rollback;
