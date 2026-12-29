\i supabase/tests/setup.sql
begin;
select no_plan();

-- Autonomous mode closeout (PM-497): turning the mode on keeps an exact accepted
-- policy and turning it off restores it, and only set_camera_autonomous_mode writes
-- vision.auto_apply_enabled.
do $$
declare o uuid; u uuid; staff uuid; f uuid; fu uuid;
begin
  perform set_config('request.jwt.claim.role','service_role',true);
  select org_id,user_id into o,u from test_make_camera_org('camera_autonomous_exact');
  select org_id,user_id into f,fu from test_make_camera_org('camera_autonomous_exact_fresh');
  staff := gen_random_uuid();
  insert into auth.users(id,email,raw_app_meta_data,raw_user_meta_data)
    values(staff,'autonomous-exact-staff@example.test','{}','{}');
  insert into users(id,organization_id,email,name,role)
    values(staff,o,'autonomous-exact-staff@example.test','Staff','staff');
  -- An exact policy, activated the way an administrator does: with the service role.
  insert into org_settings(organization_id,key,value) values
    (o,'vision.auto_apply_enabled','true'),
    (o,'vision.semantic_accepted_policy',jsonb_build_object('model_id','sha256:'||repeat('a',64),
      'policy_id','sha256:'||repeat('b',64),'evaluation_receipt_sha256',repeat('c',64),
      'camera_id',gen_random_uuid(),'room_id',gen_random_uuid(),'config_revision','r1'))
    on conflict(organization_id,key) do update set value=excluded.value;
  perform set_config('test.exact.org',o::text,true);
  perform set_config('test.exact.owner',u::text,true);
  perform set_config('test.exact.staff',staff::text,true);
  perform set_config('test.exact.fresh_org',f::text,true);
  perform set_config('test.exact.fresh_owner',fu::text,true);
  perform set_config('test.exact.policy',(select value::text from org_settings
    where organization_id=o and key='vision.semantic_accepted_policy'),true);
end $$;

create function pg_temp.policy(p_org text default current_setting('test.exact.org')) returns jsonb
language sql as $$
  select value from org_settings where organization_id=p_org::uuid
    and key='vision.semantic_accepted_policy'
$$;
create function pg_temp.auto(p_org text default current_setting('test.exact.org')) returns jsonb
language sql as $$
  select value from org_settings where organization_id=p_org::uuid and key='vision.auto_apply_enabled'
$$;

-- ── Turning autonomous mode on keeps the exact policy ─────────────────────
select test_set_auth_uid(current_setting('test.exact.owner')::uuid);
select is((select (public.set_camera_autonomous_mode(true))->>'enabled'),'true',
  'the owner turns autonomous mode on over an exact policy');
reset role;
select is(pg_temp.policy()->>'mode','autonomous','the stored record is the autonomous one');
select is(pg_temp.policy()->'exact_policy',current_setting('test.exact.policy')::jsonb,
  'the exact policy it replaced is kept inside it, untouched');

select test_set_auth_uid(current_setting('test.exact.owner')::uuid);
select is((select (public.set_camera_autonomous_mode(true))->>'enabled'),'true','turning it on again');
reset role;
select is(pg_temp.policy()->'exact_policy',current_setting('test.exact.policy')::jsonb,
  'keeps the same exact policy');
select ok(not (pg_temp.policy()->'exact_policy' ? 'mode'),
  'and never nests one autonomous record inside another');

-- ── Turning it off puts the exact policy back as it was ───────────────────
select test_set_auth_uid(current_setting('test.exact.owner')::uuid);
select is((select (public.set_camera_autonomous_mode(false))->>'enabled'),'false','the owner turns it off');
reset role;
select is(pg_temp.policy(),current_setting('test.exact.policy')::jsonb,
  'the exact policy is restored exactly as it was stored');
select is(pg_temp.auto(),'false'::jsonb,'and off still stops every automatic write');

select test_set_auth_uid(current_setting('test.exact.owner')::uuid);
select is((select (public.set_camera_autonomous_mode(false))->>'enabled'),'false','turning it off again');
reset role;
select is(pg_temp.policy(),current_setting('test.exact.policy')::jsonb,
  'leaves the exact policy alone');

-- ── Without an exact policy, off removes the autonomous record ────────────
select test_set_auth_uid(current_setting('test.exact.fresh_owner')::uuid);
select is((select (public.set_camera_autonomous_mode(true))->>'enabled'),'true','a fresh organization turns it on');
reset role;
select ok(not (pg_temp.policy(current_setting('test.exact.fresh_org')) ? 'exact_policy'),
  'with no exact policy there is nothing to keep');
select test_set_auth_uid(current_setting('test.exact.fresh_owner')::uuid);
select is((select (public.set_camera_autonomous_mode(false))->>'enabled'),'false','and off again');
reset role;
select is(pg_temp.policy(current_setting('test.exact.fresh_org')),null::jsonb,
  'it is left with no acceptance record');

-- ── Only the switch writes vision.auto_apply_enabled ──────────────────────
select test_set_auth_uid(current_setting('test.exact.owner')::uuid);
select throws_ok($$select public.set_org_setting('vision.auto_apply_enabled','true'::jsonb)$$,
  'P0001','invalid: unknown setting key vision.auto_apply_enabled',
  'an owner cannot flip the switch through set_org_setting');
reset role;
select is(pg_temp.auto(),'false'::jsonb,'the refused write changes nothing');

select test_set_auth_uid(current_setting('test.exact.owner')::uuid);
select lives_ok($$select public.set_org_setting('optimization.default_mode','"cheapest"'::jsonb)$$,
  'set_org_setting still writes the keys it owns');
reset role;

select test_set_auth_uid(current_setting('test.exact.staff')::uuid);
select throws_ok($$select public.set_org_setting('vision.auto_apply_enabled','true'::jsonb)$$,
  'P0001','forbidden: capability','staff are refused before the key is looked at');
reset role;

select * from finish();
rollback;
