\i supabase/tests/setup.sql
begin;
select no_plan();
-- These assertions exercise service-side Stripe/camera writes. The billing
-- trigger still applies; unrelated user setup-workflow guards do not.
select set_config('request.jwt.claim.role','service_role',true);

do $$ declare o uuid; u uuid; l uuid; r uuid;
begin
  select org_id,user_id into o,u from test_make_org('billing_camera_limit');
  update organizations set billing_status='active' where id=o;
  perform set_config('test.billing.org',o::text,true);
  perform set_config('test.billing.user',u::text,true);
  insert into locations(organization_id,name) values(o,'Building') returning id into l;
  insert into rooms(organization_id,location_id,name) values(o,l,'Pantry') returning id into r;
  perform set_config('test.billing.room',r::text,true);
  insert into cameras(id,organization_id,label,connection_type,status) values
    ('d6100000-0000-4000-8000-000000000001',o,'First','rtsp','discovered'),
    ('d6100000-0000-4000-8000-000000000002',o,'Second','rtsp','discovered');
end $$;

select is((select plan from organizations where id=current_setting('test.billing.org')::uuid),
  'starter','new organizations default to Starter');
select is((select ai_included_micros from organizations where id=current_setting('test.billing.org')::uuid),
  10000000::bigint,'Starter includes ten dollars AI allowance');
select function_privs_are('public','sync_billing_entitlements',array['uuid','text','integer','boolean'],
  'authenticated',array[]::name[],'members cannot grant themselves paid entitlements');
select function_privs_are('public','sync_billing_entitlements',array['uuid','text','integer','boolean'],
  'anon',array[]::name[],'anonymous callers cannot grant entitlements');
select throws_ok($$select sync_billing_entitlements(current_setting('test.billing.org')::uuid,'starter',1)$$,
  'P0001','invalid: unsupported billing plan or camera allowance','Starter cannot buy camera extras');
select throws_ok($$select sync_billing_entitlements(current_setting('test.billing.org')::uuid,'pro',-1)$$,
  'P0001','invalid: unsupported billing plan or camera allowance','negative camera quantities rejected');
select throws_ok($$update cameras set room_id=current_setting('test.billing.room')::uuid
  where id='d6100000-0000-4000-8000-000000000001'$$,
  'P0001','forbidden: camera access requires an unexpired trial or paid Pro subscription',
  'Starter cannot assign a discovered camera even through service writes');
select lives_ok($$select sync_billing_entitlements(current_setting('test.billing.org')::uuid,'pro',0)$$,
  'paid Pro update succeeds');
select is((select ai_included_micros from organizations where id=current_setting('test.billing.org')::uuid),
  90000000::bigint,'selected Pro immediately includes its camera slot credit');
select lives_ok($$update cameras set room_id=current_setting('test.billing.room')::uuid,status='paused'
  where id='d6100000-0000-4000-8000-000000000001'$$,'Pro assigns its included camera');
select throws_ok($$update cameras set room_id=current_setting('test.billing.room')::uuid
  where id='d6100000-0000-4000-8000-000000000002'$$,
  'P0001','conflict: camera allowance reached. Disconnect an existing camera or review Settings > Billing',
  'paused assigned camera occupies its slot');
select throws_ok($$select sync_billing_entitlements(current_setting('test.billing.org')::uuid,'starter',0)$$,
  'P0001','conflict: disconnect cameras above the new allowance before changing your plan',
  'normal downgrade requires freeing capacity');
select lives_ok($$select sync_billing_entitlements(current_setting('test.billing.org')::uuid,'pro',1)$$,
  'explicit camera purchase increases capacity');
select is((select ai_included_micros from organizations where id=current_setting('test.billing.org')::uuid),
  90000000::bigint,'a selected extra camera does not grant credit above the Pro plan level');
select lives_ok($$update cameras set room_id=current_setting('test.billing.room')::uuid,status='paused'
  where id='d6100000-0000-4000-8000-000000000002'$$,'purchased second slot can be assigned');
select lives_ok($$select sync_billing_entitlements(current_setting('test.billing.org')::uuid,'starter',0,true)$$,
  'Stripe cancellation can force Starter without destroying camera configuration');
select is((select count(*)::integer from cameras where organization_id=current_setting('test.billing.org')::uuid
  and room_id is not null),2,'forced downgrade preserves both camera assignments');
select is((select ai_included_micros from organizations where id=current_setting('test.billing.org')::uuid),
  10000000::bigint,'forced downgrade restores Starter allowance');
select throws_ok($$update cameras set status='active' where id='d6100000-0000-4000-8000-000000000001'$$,
  'P0001','forbidden: camera access requires an unexpired trial or paid Pro subscription',
  'legacy assigned cameras cannot resume after downgrade');

select * from finish();
rollback;
