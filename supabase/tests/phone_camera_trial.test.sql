\i supabase/tests/setup.sql
begin;
select no_plan();
\ir fixtures/phone_camera_setup.sql
select sync_billing_entitlements('a5460001-0000-4000-8000-000000000001','starter',0,true);
update organizations set billing_status='trialing',trial_ends_at=now()+interval '30 days' where id='a5460001-0000-4000-8000-000000000001';
update agents set agent_version='0.3.19' where organization_id='a5460001-0000-4000-8000-000000000001';
select test_set_auth_uid('a5460002-0000-4000-8000-000000000001');
select is(test_phone_start()->>'state','armed','Starter trial can start phone setup without Pro');
reset role;
select is(test_phone_update('endpoint','{"address":"192.168.5.10","port":50000,"certificate_sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}')->>'state','ready','trial runtime publishes its supported local endpoint');
select is(test_phone_update('authorize','{"nonce_hash":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","authorization_id":"a5460008-0000-4000-8000-000000000001"}')->>'state','authorized','trial actor can authorize local setup');
select is(test_phone_update('prepare','{"camera_id":"a5460006-0000-4000-8000-000000000001","room_id":"a5460005-0000-4000-8000-000000000001","monitoring_box":{"x":0.1,"y":0.1,"width":0.5,"height":0.5},"frame_age_ms":10}')->>'state','prepared','trial setup requires the normal area and fresh-frame proof');
select test_set_auth_uid('a5460002-0000-4000-8000-000000000001');
select is(phone_camera_setup_commit((test_phone_start()->>'id')::uuid,true)->>'state','committed','Starter trial can actually commit phone camera activation');
select is((select status::text from cameras where id='a5460006-0000-4000-8000-000000000001'),'active','trial phone camera is active without paid conversion');
reset role;
update organizations set trial_ends_at=now(),has_payment_method=true where id='a5460001-0000-4000-8000-000000000001';
select test_set_auth_uid('a5460002-0000-4000-8000-000000000001');
select throws_ok($$select test_phone_start()$$,'P0001','forbidden: camera access requires an unexpired trial or paid Pro subscription','card on file cannot extend expired phone setup access');
select * from finish();
rollback;
