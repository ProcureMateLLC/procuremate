\i supabase/tests/setup.sql
begin;
select plan(4);

-- vision.confidence_medium_threshold had no reader. A new organization no
-- longer gets it, and the settings RPC no longer writes it back.
do $$
declare
  v_user uuid := gen_random_uuid();
  v_org  uuid;
begin
  insert into auth.users
    (id, email, created_at, updated_at, raw_app_meta_data, raw_user_meta_data, is_super_admin, encrypted_password)
    values (v_user, 'medium-retired@example.test', now(), now(), '{}'::jsonb, '{}'::jsonb, false, '');
  perform test_set_auth_uid(v_user);
  v_org := create_org_with_locations('Medium threshold retired', 'nursing_home', array['Supply room'],
    null, 'smart');
  perform set_config('test.medium.org', v_org::text, true);
  perform set_config('test.medium.user', v_user::text, true);
end $$;
set local role postgres;

select is(
  (select count(*)::integer from org_settings
     where organization_id = current_setting('test.medium.org')::uuid
       and key = 'vision.confidence_medium_threshold'),
  0,
  'a new organization is not seeded with the retired medium threshold'
);
select is(
  (select value from org_settings
     where organization_id = current_setting('test.medium.org')::uuid
       and key = 'vision.confidence_high_threshold'),
  '0.85'::jsonb,
  'the threshold the gates read is still seeded'
);

select test_set_auth_uid(current_setting('test.medium.user')::uuid);
select throws_ok(
  $$select set_org_setting('vision.confidence_medium_threshold', '0.6'::jsonb)$$,
  'P0001',
  'invalid: unknown setting key vision.confidence_medium_threshold',
  'the retired key cannot be written back'
);
select lives_ok(
  $$select set_org_setting('vision.confidence_high_threshold', '0.9'::jsonb)$$,
  'the threshold the gates read stays writable'
);
set local role postgres;

select * from finish();
rollback;
