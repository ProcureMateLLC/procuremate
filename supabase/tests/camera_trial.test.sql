\i supabase/tests/setup.sql
begin;
select no_plan();
select set_config('request.jwt.claim.role','service_role',true);
do $$ declare o uuid; u uuid; l uuid; r uuid; a uuid; c uuid;
begin
 select org_id,user_id into o,u from test_make_org('first_camera_trial');
 perform set_config('test.trial.org',o::text,true);
 perform set_config('test.trial.user',u::text,true);
 -- Same first-time 30-day window the existing signup defaults provide.
 update organizations set billing_status='trialing', trial_ends_at=now()+interval '30 days' where id=o;
 insert into locations(organization_id,name) values(o,'Bagel shop') returning id into l;
 insert into rooms(organization_id,location_id,name) values(o,l,'Dry storage') returning id into r;
 perform set_config('test.trial.room',r::text,true);
 insert into agents(organization_id,token_hash,status,agent_version) values(o,'trial-camera-agent','online','0.3.19') returning id into a;
 insert into cameras(organization_id,label,connection_type,status,agent_ref)
 values(o,'Trial camera','rtsp','discovered',a) returning id into c;
 perform set_config('test.trial.camera',c::text,true);
 insert into cameras(id,organization_id,label,connection_type,status,agent_ref) values('d8100000-0000-4000-8000-000000000002',o,'Extra','rtsp','discovered',a);
end $$;
select is((select plan from organizations where id=current_setting('test.trial.org')::uuid),'starter','trial camera does not silently subscribe to Pro');
select lives_ok($$insert into cameras(organization_id,label,connection_type,status,room_id)
 values(current_setting('test.trial.org')::uuid,'Retired trial webcam','webcam','active',current_setting('test.trial.room')::uuid)$$,
 'an active retired webcam does not use the Starter trial slot');
select lives_ok($$insert into cameras(organization_id,label,connection_type,status,room_id)
 values(current_setting('test.trial.org')::uuid,'Retired trial phone','phone','paused',current_setting('test.trial.room')::uuid)$$,
 'an assigned retired phone does not use the Starter trial slot');
update agents set agent_version='0.3.18' where organization_id=current_setting('test.trial.org')::uuid;
select test_set_auth_uid(current_setting('test.trial.user')::uuid);
select throws_ok($$select public.activate_camera_for_room(current_setting('test.trial.camera')::uuid,current_setting('test.trial.room')::uuid,'Trial camera',true)$$,'P0001','forbidden: update ProcureMate Desktop to use a trial camera','old runtime cannot bypass offline trial expiry');
reset role;
select set_config('request.jwt.claim.role','service_role',true);
update agents set agent_version='0.3.19-preview' where organization_id=current_setting('test.trial.org')::uuid;
select test_set_auth_uid(current_setting('test.trial.user')::uuid);
select throws_ok($$select public.activate_camera_for_room(current_setting('test.trial.camera')::uuid,current_setting('test.trial.room')::uuid,'Trial camera',true)$$,'P0001','forbidden: update ProcureMate Desktop to use a trial camera','a malformed Helper version cannot bypass offline trial expiry');
reset role;
select set_config('request.jwt.claim.role','service_role',true);
update agents set agent_version=null where organization_id=current_setting('test.trial.org')::uuid;
select test_set_auth_uid(current_setting('test.trial.user')::uuid);
select throws_ok($$select public.activate_camera_for_room(current_setting('test.trial.camera')::uuid,current_setting('test.trial.room')::uuid,'Trial camera',true)$$,'P0001','forbidden: update ProcureMate Desktop to use a trial camera','an unknown Helper version cannot bypass offline trial expiry');
reset role;
select set_config('request.jwt.claim.role','service_role',true);
update agents set agent_version='0.3.19' where organization_id=current_setting('test.trial.org')::uuid;
select test_set_auth_uid(current_setting('test.trial.user')::uuid);
select throws_ok($$select public.activate_camera_for_room(current_setting('test.trial.camera')::uuid,current_setting('test.trial.room')::uuid,'Trial camera',false)$$,'P0001','invalid: hosted frame processing must be acknowledged','trial activation still requires consent');
select lives_ok($$select public.activate_camera_for_room(current_setting('test.trial.camera')::uuid,current_setting('test.trial.room')::uuid,'Trial camera',true)$$,'new Starter trial owner can actually activate the first camera without Pro');
select is((select status::text from cameras where id=current_setting('test.trial.camera')::uuid),'active','the actual camera is active');
reset role;
select set_config('request.jwt.claim.role','service_role',true);
select throws_ok($$update cameras set room_id=current_setting('test.trial.room')::uuid where id='d8100000-0000-4000-8000-000000000002'$$,'P0001','conflict: camera allowance reached. Disconnect an existing camera or review Settings > Billing','second trial camera rejected');
update cameras set status='paused' where id=current_setting('test.trial.camera')::uuid;
update organizations set trial_ends_at=now(), has_payment_method=true where id=current_setting('test.trial.org')::uuid;
select test_set_auth_uid(current_setting('test.trial.user')::uuid);
select throws_ok($$select public.resume_camera_monitoring(current_setting('test.trial.camera')::uuid)$$,'P0001','forbidden: camera access requires an unexpired trial or paid Pro subscription','trial expiration stops actual permission even with card on file');
reset role;
select set_config('request.jwt.claim.role','service_role',true);
select sync_billing_entitlements(current_setting('test.trial.org')::uuid,'pro',0,true);
update organizations set billing_status='active' where id=current_setting('test.trial.org')::uuid;
select test_set_auth_uid(current_setting('test.trial.user')::uuid);
select lives_ok($$select public.resume_camera_monitoring(current_setting('test.trial.camera')::uuid)$$,'paid Pro conversion resumes existing camera without reconnecting it');
select * from finish();
rollback;
