\i supabase/tests/setup.sql
begin;
select plan(52);

do $$
declare
  v_org uuid;
  v_owner uuid;
  v_other_org uuid;
  v_other_owner uuid;
  v_manager uuid := gen_random_uuid();
  v_staff uuid := gen_random_uuid();
  v_removed uuid := gen_random_uuid();
  v_unaffiliated uuid := gen_random_uuid();
  v_hub uuid := gen_random_uuid();
  v_other_hub uuid := gen_random_uuid();
begin
  select org_id, user_id into v_org, v_owner from test_make_org('SettingsA');
  select org_id, user_id into v_other_org, v_other_owner from test_make_org('SettingsB');
  insert into auth.users(id, email) values
    (v_manager, 'settings-manager@example.test'),
    (v_staff, 'settings-staff@example.test'),
    (v_removed, 'settings-removed@example.test'),
    (v_unaffiliated, 'settings-unaffiliated@example.test');
  insert into public.users(id, organization_id, email, role, removed_at) values
    (v_manager, v_org, 'settings-manager@example.test', 'manager', null),
    (v_staff, v_org, 'settings-staff@example.test', 'staff', null),
    (v_removed, v_org, 'settings-removed@example.test', 'manager', now());
  insert into public.locations(id, organization_id, name) values
    (v_hub, v_org, 'Main building'), (v_other_hub, v_other_org, 'Other building');

  perform set_config('test.settings.org', v_org::text, true);
  perform set_config('test.settings.owner', v_owner::text, true);
  perform set_config('test.settings.manager', v_manager::text, true);
  perform set_config('test.settings.staff', v_staff::text, true);
  perform set_config('test.settings.removed', v_removed::text, true);
  perform set_config('test.settings.unaffiliated', v_unaffiliated::text, true);
  perform set_config('test.settings.other_org', v_other_org::text, true);
  perform set_config('test.settings.other_hub', v_other_hub::text, true);
  perform set_config('test.settings.patch', jsonb_build_object(
    'name', 'Alex care center', 'vertical', 'nursing_home', 'city', 'Brooklyn',
    'state', 'NY', 'address', '100 Main Street', 'tax_id', 'test-tax-id',
    'capacity', 125, 'hub_location_id', v_hub, 'monitoring_paused', true,
    'notify_low_stock', false, 'notify_camera_offline', false,
    'notify_review_queue', false, 'notify_daily_summary', true,
    'ai_model_tier', 'capable'
  )::text, true);
  perform set_config('test.settings.protected', (
    select (to_jsonb(o) - array[
      'name', 'vertical', 'city', 'state', 'address', 'tax_id', 'capacity',
      'hub_location_id', 'monitoring_paused', 'notify_low_stock',
      'notify_camera_offline', 'notify_review_queue', 'notify_daily_summary',
      'ai_model_tier', 'updated_at'
    ])::text from public.organizations o where o.id = v_org
  ), true);
  perform set_config('test.settings.other_before', (
    select to_jsonb(o)::text from public.organizations o where o.id = v_other_org
  ), true);
end $$;

select ok(not has_function_privilege('anon', 'public.update_organization_settings(jsonb)', 'execute'),
  'Anonymous callers cannot execute organization settings updates');
select ok(has_function_privilege('authenticated', 'public.update_organization_settings(jsonb)', 'execute'),
  'Authenticated callers can reach the guarded settings writer');
select ok(not has_function_privilege('service_role', 'public.update_organization_settings(jsonb)', 'execute'),
  'The user settings writer is not exposed to the service role');

select test_set_auth_uid(current_setting('test.settings.owner')::uuid);
do $$ begin
  perform set_config('test.settings.saved', public.update_organization_settings(
    current_setting('test.settings.patch')::jsonb
  )::text, true);
end $$;

select ok((select to_jsonb(o) @> current_setting('test.settings.patch')::jsonb
  from public.organizations o where o.id = current_setting('test.settings.org')::uuid),
  'An owner saves every workspace, monitoring, notification, and AI setting');
select is(current_setting('test.settings.saved')::jsonb,
  (select to_jsonb(o) from public.organizations o where o.id = current_setting('test.settings.org')::uuid),
  'The RPC returns the complete saved organization, matching the existing route contract');
select is((select to_jsonb(o) - array[
    'name', 'vertical', 'city', 'state', 'address', 'tax_id', 'capacity',
    'hub_location_id', 'monitoring_paused', 'notify_low_stock',
    'notify_camera_offline', 'notify_review_queue', 'notify_daily_summary',
    'ai_model_tier', 'updated_at'
  ] from public.organizations o where o.id = current_setting('test.settings.org')::uuid),
  current_setting('test.settings.protected')::jsonb,
  'A successful save leaves tenant identity, billing entitlements, and all other protected fields unchanged');

select test_set_auth_uid(current_setting('test.settings.manager')::uuid);
select is(public.update_organization_settings('{"name":"Manager saved","ai_model_tier":"fast"}') ->> 'ai_model_tier',
  'fast', 'Managers can save settings through the same writer as owners');
select test_set_auth_uid(current_setting('test.settings.owner')::uuid);
select is(public.update_organization_settings('{"ai_model_tier":"balanced"}') ->> 'ai_model_tier',
  'balanced', 'The AI-only save supports the balanced tier');
select ok((select to_jsonb(o) @> (
    current_setting('test.settings.patch')::jsonb || '{"name":"Manager saved","ai_model_tier":"balanced"}'::jsonb
  ) from public.organizations o where o.id = current_setting('test.settings.org')::uuid),
  'Partial saves preserve every omitted workspace and notification value');
select ok(public.update_organization_settings('{"capacity":null,"hub_location_id":null}')
  @> '{"capacity":null,"hub_location_id":null}'::jsonb,
  'Explicit null clears nullable capacity and hub settings');
select ok(public.update_organization_settings('{"capacity":0,"city":"","state":"","address":"","tax_id":"","monitoring_paused":false}')
  @> '{"capacity":0,"city":"","state":"","address":"","tax_id":"","monitoring_paused":false}'::jsonb,
  'Zero, empty optional text, and false are saved rather than treated as omitted');
select is(public.update_organization_settings('{"capacity":2147483647}') ->> 'capacity',
  '2147483647', 'The largest supported capacity saves without overflow');

-- Direct RPC callers cannot rely on route validation being present.
select throws_ok(format('select public.update_organization_settings(%L::jsonb)', bad.patch),
  'P0001', bad.message, bad.description)
from (values
  (null::text, 'invalid: provide at least one organization setting', 'SQL null patches are rejected'),
  ('null', 'invalid: provide at least one organization setting', 'JSON null patches are rejected'),
  ('[]', 'invalid: provide at least one organization setting', 'Array patches are rejected'),
  ('{}', 'invalid: provide at least one organization setting', 'Empty patches are rejected'),
  ('{"name":""}', 'invalid: name must not be empty', 'An empty workspace name is rejected'),
  ('{"name":null}', 'invalid: name must be text', 'Required names cannot be cleared'),
  ('{"city":12}', 'invalid: city must be text', 'Numeric input is not coerced into text'),
  ('{"vertical":"unknown"}', 'invalid: unsupported vertical', 'Unknown verticals are rejected'),
  ('{"vertical":null}', 'invalid: vertical must be text', 'A vertical cannot be cleared'),
  ('{"monitoring_paused":"true"}', 'invalid: monitoring_paused must be true or false', 'Boolean strings are rejected'),
  ('{"notify_low_stock":null}', 'invalid: notify_low_stock must be true or false', 'Notification preferences cannot be null'),
  ('{"ai_model_tier":"max"}', 'invalid: unsupported AI model tier', 'Unknown AI model tiers are rejected'),
  ('{"ai_model_tier":null}', 'invalid: ai_model_tier must be text', 'AI model tier cannot be null'),
  ('{"capacity":-1}', 'invalid: capacity must be a nonnegative integer or null', 'Negative capacity is rejected'),
  ('{"capacity":0.5}', 'invalid: capacity must be a nonnegative integer or null', 'Fractional capacity is rejected'),
  ('{"capacity":2147483648}', 'invalid: capacity must be a nonnegative integer or null', 'Capacity overflow is a controlled validation error'),
  ('{"capacity":"10"}', 'invalid: capacity must be a nonnegative integer or null', 'Numeric strings are rejected'),
  ('{"hub_location_id":42}', 'invalid: hub_location_id must be a building id or null', 'Numeric hub identifiers are rejected'),
  ('{"hub_location_id":"not-a-uuid"}', 'invalid: hub_location_id must be a building id or null', 'Malformed hub identifiers are rejected')
) as bad(patch, message, description);

select throws_ok(format('select public.update_organization_settings(%L::jsonb)',
    jsonb_build_object('name', 'Must not save', blocked.key, blocked.value)::text),
  'P0001', 'invalid: unsupported organization setting',
  format('Settings cannot change protected field %s', blocked.key))
from (values
  ('plan', '"pro"'::jsonb),
  ('billing_status', '"active"'::jsonb),
  ('paid_camera_count', '999'::jsonb),
  ('ai_included_micros', '999999999'::jsonb),
  ('included_locations', '999'::jsonb),
  ('stripe_customer_id', '"cus_not_mine"'::jsonb),
  ('deleted_at', 'null'::jsonb),
  ('id', to_jsonb(current_setting('test.settings.other_org'))),
  ('organization_id', to_jsonb(current_setting('test.settings.other_org'))),
  ('ai_auto_approve_threshold', '0'::jsonb),
  ('settings', '{}'::jsonb)
) as blocked(key, value);

select throws_ok(format('select public.update_organization_settings(%L::jsonb)',
    jsonb_build_object('name', 'Must not save', 'hub_location_id', current_setting('test.settings.other_hub'))::text),
  'P0001', 'invalid: That building is not in your organization',
  'An owner cannot assign another tenant building as the hub');
select throws_ok(format('select public.update_organization_settings(%L::jsonb)',
    jsonb_build_object('name', 'Must not save', 'hub_location_id', gen_random_uuid())::text),
  'P0001', 'invalid: That building is not in your organization',
  'Missing buildings receive the same safe refusal as foreign buildings');
select is((select name from public.organizations where id = current_setting('test.settings.org')::uuid),
  'Manager saved', 'A rejected mixed patch does not partially save its valid fields');
select throws_ok(format('update public.organizations set name = ''Bypass'' where id = %L',
    current_setting('test.settings.org')), '42501', null,
  'The direct organization UPDATE grant remains closed after adding the RPC');

select test_set_auth_uid(current_setting('test.settings.staff')::uuid);
select throws_ok($$select public.update_organization_settings('{"name":"Staff save"}')$$,
  'P0001', 'forbidden: only an admin can change organization settings', 'Staff cannot save organization settings');
select test_set_auth_uid(current_setting('test.settings.removed')::uuid);
select throws_ok($$select public.update_organization_settings('{"name":"Removed save"}')$$,
  'P0001', 'forbidden: active workspace membership required', 'A removed manager cannot save organization settings');
select test_set_auth_uid(current_setting('test.settings.unaffiliated')::uuid);
select throws_ok($$select public.update_organization_settings('{"name":"No membership"}')$$,
  'P0001', 'forbidden: active workspace membership required', 'An authenticated user without membership cannot save settings');
reset role;
select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claims', '{}', true);
select throws_ok($$select public.update_organization_settings('{"name":"No identity"}')$$,
  'P0001', 'forbidden: active workspace membership required', 'Missing identity is rejected inside the function');

select is((select to_jsonb(o) from public.organizations o where o.id = current_setting('test.settings.other_org')::uuid),
  current_setting('test.settings.other_before')::jsonb,
  'Successful and refused saves leave the other tenant completely unchanged');
update public.organizations set deleted_at = now() where id = current_setting('test.settings.org')::uuid;
select test_set_auth_uid(current_setting('test.settings.owner')::uuid);
select throws_ok($$select public.update_organization_settings('{"name":"Deleted workspace"}')$$,
  'P0001', 'forbidden: active workspace membership required', 'An owner cannot update a deleted workspace');

select * from finish();
rollback;
