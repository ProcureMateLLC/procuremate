\i supabase/tests/setup.sql
begin;
select no_plan();
select set_config('request.jwt.claim.role','service_role',true);
-- A Pro checkout during the trial stays 'trialing' in Stripe until the trial ends.
do $$ declare o uuid; u uuid; l uuid; a uuid; r1 uuid; r2 uuid; r3 uuid; r4 uuid;
begin
 select org_id,user_id into o,u from test_make_org('pro_checkout_during_trial');
 perform set_config('test.pro.org',o::text,true);
 update organizations set billing_status='trialing', trial_ends_at=now()+interval '20 days' where id=o;
 perform sync_billing_entitlements(o,'pro',2,true);
 insert into locations(organization_id,name) values(o,'Clinic') returning id into l;
 insert into rooms(organization_id,location_id,name) values(o,l,'Supply A') returning id into r1;
 insert into rooms(organization_id,location_id,name) values(o,l,'Supply B') returning id into r2;
 insert into rooms(organization_id,location_id,name) values(o,l,'Supply C') returning id into r3;
 insert into rooms(organization_id,location_id,name) values(o,l,'Supply D') returning id into r4;
 perform set_config('test.pro.room1',r1::text,true);
 perform set_config('test.pro.room2',r2::text,true);
 perform set_config('test.pro.room3',r3::text,true);
 perform set_config('test.pro.room4',r4::text,true);
 -- The installed Helper (Release A) predates the offline trial deadline.
 insert into agents(organization_id,token_hash,status,agent_version)
   values(o,'pro-trial-agent','online','0.3.18') returning id into a;
 insert into cameras(id,organization_id,label,connection_type,status,agent_ref) values
  ('d8200000-0000-4000-8000-000000000001',o,'One','rtsp','discovered',a),
  ('d8200000-0000-4000-8000-000000000002',o,'Two','rtsp','discovered',a),
  ('d8200000-0000-4000-8000-000000000003',o,'Three','rtsp','discovered',a),
  ('d8200000-0000-4000-8000-000000000004',o,'Four','rtsp','discovered',a);
end $$;

select lives_ok($$insert into cameras(organization_id,label,connection_type,status,room_id)
 values(current_setting('test.pro.org')::uuid,'Retired Pro webcam','webcam','active',current_setting('test.pro.room1')::uuid)$$,
 'an active webcam does not use the no-card Pro trial allowance');
select lives_ok($$insert into cameras(organization_id,label,connection_type,status,room_id)
 values(current_setting('test.pro.org')::uuid,'Retired Pro phone','phone','paused',current_setting('test.pro.room2')::uuid)$$,
 'an assigned phone does not use the no-card Pro trial allowance');

-- Without a card, choosing Pro during the trial is not a larger free trial: the
-- one camera is trial-only, so it needs the deadline-aware Helper.
select throws_ok(
  $$update cameras set room_id=current_setting('test.pro.room1')::uuid where id='d8200000-0000-4000-8000-000000000001'$$,
  'P0001', 'forbidden: update ProcureMate Desktop to use a trial camera',
  'a no-card Pro trial camera is trial-only and needs the deadline-aware Helper');

update agents set agent_version='0.3.19' where organization_id=current_setting('test.pro.org')::uuid;
select lives_ok(
  $$update cameras set room_id=current_setting('test.pro.room1')::uuid where id='d8200000-0000-4000-8000-000000000001'$$,
  'a no-card Pro trial may assign one network camera beside retired browser rows');
select throws_ok(
  $$update cameras set room_id=current_setting('test.pro.room2')::uuid where id='d8200000-0000-4000-8000-000000000002'$$,
  'P0001', 'conflict: camera allowance reached. Disconnect an existing camera or review Settings > Billing',
  'paid extras without a card do not expand the one-camera trial');
select lives_ok($$select sync_billing_entitlements(current_setting('test.pro.org')::uuid,'starter',0)$$,
 'one trial network camera plus browser rows does not prevent choosing Starter');
select lives_ok($$select sync_billing_entitlements(current_setting('test.pro.org')::uuid,'pro',2)$$,
 'choosing Pro again keeps the card-aware trial rule');

update organizations set has_payment_method=true where id=current_setting('test.pro.org')::uuid;
update agents set agent_version='0.3.18' where organization_id=current_setting('test.pro.org')::uuid;
select lives_ok(
  $$update cameras set room_id=current_setting('test.pro.room1')::uuid where id='d8200000-0000-4000-8000-000000000001'$$,
  'a Pro checkout with a card on file uses its allowance on the installed Helper');
select lives_ok(
  $$update cameras set room_id=current_setting('test.pro.room2')::uuid where id='d8200000-0000-4000-8000-000000000002'$$,
  'and is not capped at one camera during the trial');
select lives_ok($$select sync_billing_entitlements(current_setting('test.pro.org')::uuid,'pro',1)$$,
 'card-backed Pro trial can reduce to one paid extra with two network cameras and browser rows');
select throws_ok($$select sync_billing_entitlements(current_setting('test.pro.org')::uuid,'pro',0)$$,
 'P0001','conflict: disconnect cameras above the new allowance before changing your plan',
 'the billing guard still counts both network cameras during a card-backed trial');
select throws_ok($$select sync_billing_entitlements(current_setting('test.pro.org')::uuid,'starter',0)$$,
 'P0001','conflict: disconnect cameras above the new allowance before changing your plan',
 'a card-backed Pro trial cannot downgrade two network cameras into one Starter slot');
select lives_ok($$select sync_billing_entitlements(current_setting('test.pro.org')::uuid,'pro',2)$$,
 'restoring a paid extra preserves the trial entitlement');

-- Outside the trial the plan rule is unchanged: Pro keeps 1 + paid cameras
-- whatever its billing status (billing enforcement is a separate switch).
update organizations set billing_status='past_due', trial_ends_at=now()-interval '1 day'
  where id=current_setting('test.pro.org')::uuid;
select lives_ok(
  $$update cameras set room_id=current_setting('test.pro.room3')::uuid where id='d8200000-0000-4000-8000-000000000003'$$,
  'past_due Pro keeps its plan allowance');
select throws_ok(
  $$update cameras set room_id=current_setting('test.pro.room4')::uuid where id='d8200000-0000-4000-8000-000000000004'$$,
  'P0001', 'conflict: camera allowance reached. Disconnect an existing camera or review Settings > Billing',
  'the allowance is still 1 + paid cameras');

select * from finish();
rollback;
