\i supabase/tests/setup.sql
begin;
select no_plan();
\ir fixtures/phone_camera_setup.sql
select function_privs_are('public','phone_camera_setup_start',array['uuid','uuid','text'],'anon',array[]::name[],'no anonymous setup');
select function_privs_are('public','agent_phone_camera_setup_update',array['uuid','uuid','uuid','text','jsonb'],
 'authenticated',array[]::name[],'a phone cannot impersonate the Helper');
select ok((select relrowsecurity from pg_class where oid='camera_setup.sessions'::regclass),'private sessions also have RLS');
select test_set_auth_uid('a5460002-0000-4000-8000-000000000002');
select throws_ok($$select test_phone_start()$$,'P0001','forbidden: camera setup requires a current administrator','staff denied');
reset role;
select test_set_auth_uid(user_id) from test_make_camera_org('PhoneForeign');
select throws_ok($$select test_phone_start()$$,'P0001','not found: linked camera runtime','foreign tenant denied');
reset role;
select test_set_auth_uid('a5460002-0000-4000-8000-000000000001');
select throws_ok($$select * from camera_setup.sessions$$,'42501',null,'session internals never readable by phone');
select is(test_phone_start()->>'state','armed','admin arms the selected Helper');
select is(test_phone_start()->>'state','armed','lost start response returns the same session');
select throws_ok($$select phone_camera_setup_start('a5460007-0000-4000-8000-000000000001',
 'a5460003-0000-4000-8000-000000000001',repeat('b',64))$$,'P0001','conflict: setup request changed','changed retry rejected');
select throws_ok($$select test_phone_start('a5460007-0000-4000-8000-000000000002')$$,
 'P0001','conflict: another phone is setting up this runtime','second phone cannot replace a live session');
select throws_ok($$select phone_camera_setup_commit((test_phone_start()->>'id')::uuid,true)$$,
 'P0001','conflict: a fresh local preview must be prepared before saving','cannot activate without local frame proof');
reset role;
select is((select count(*)::int from camera_setup.sessions),1,'one session after retry');
select is(agent_phone_camera_setup_session('a5460003-0000-4000-8000-000000000002',
 'a5460001-0000-4000-8000-000000000001',null),'null'::jsonb,'wrong Helper has no session');
select throws_ok($$select test_phone_update('endpoint','{"address":"127.0.0.1","port":50000,"certificate_sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}')$$,
 'P0001','invalid: setup requires a private IPv4 endpoint and certificate pin','loopback endpoint rejected');
select throws_ok($$select test_phone_update('endpoint','{"address":"8.8.8.8","port":50000,"certificate_sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}')$$,
 'P0001','invalid: setup requires a private IPv4 endpoint and certificate pin','public endpoint rejected');
select is(test_phone_update('endpoint','{"address":"192.168.5.10","port":50000,"certificate_sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}')->>'state','ready','private TLS endpoint published');
select is(test_phone_update('endpoint','{"address":"192.168.5.10","port":50000,"certificate_sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}')->>'state','ready','endpoint retry is stable');
select throws_ok($$select test_phone_update('endpoint','{"address":"192.168.5.11","port":50000,"certificate_sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}')$$,
 'P0001','conflict: setup endpoint changed; start again','cannot replace the pinned listener');
select throws_ok($$select test_phone_update('authorize','{"nonce_hash":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","authorization_id":"a5460008-0000-4000-8000-000000000001"}')$$,
 'P0001','conflict: setup authorization rejected','wrong nonce denied');
select is(test_phone_update('authorize','{"nonce_hash":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","authorization_id":"a5460008-0000-4000-8000-000000000001"}')->>'state','authorized','one phone authorized');
select is(test_phone_update('authorize','{"nonce_hash":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","authorization_id":"a5460008-0000-4000-8000-000000000001"}')->>'state','authorized','same authorization receipt retry is safe');
select throws_ok($$select test_phone_update('authorize','{"nonce_hash":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","authorization_id":"a5460008-0000-4000-8000-000000000002"}')$$,
 'P0001','conflict: setup authorization rejected','nonce cannot authorize a second connection');
select throws_ok($$select test_phone_update('prepare','{"camera_id":"a5460006-0000-4000-8000-000000000001","room_id":"a5460005-0000-4000-8000-000000000001","monitoring_box":{"x":0,"y":0,"width":1,"height":1},"frame_age_ms":10}')$$,
 'P0001','invalid: draw a shelf area and check a fresh preview','whole-frame setup denied');
select throws_ok($$select test_phone_update('prepare','{"camera_id":"a5460006-0000-4000-8000-000000000001","room_id":"a5460005-0000-4000-8000-000000000001","monitoring_box":{"x":0.1,"y":0.1,"width":0.5,"height":0.5},"frame_age_ms":30001}')$$,
 'P0001','invalid: draw a shelf area and check a fresh preview','stale frame denied');
select is(test_phone_update('prepare','{"camera_id":"a5460006-0000-4000-8000-000000000001","room_id":"a5460005-0000-4000-8000-000000000001","monitoring_box":{"x":0.1,"y":0.1,"width":0.5,"height":0.5},"frame_age_ms":10}')->>'state','prepared','Helper records frame-proven local preparation');
select is((select status::text from cameras where id='a5460006-0000-4000-8000-000000000001'),'discovered','preparation alone never activates');
select test_set_auth_uid('a5460002-0000-4000-8000-000000000001');
select throws_ok($$select phone_camera_setup_commit((test_phone_start()->>'id')::uuid,false)$$,
 'P0001','invalid: camera monitoring must be acknowledged','consent required');
reset role;
update users set removed_at=now() where id='a5460002-0000-4000-8000-000000000001';
select test_set_auth_uid('a5460002-0000-4000-8000-000000000001');
select throws_ok($$select test_phone_start()$$,'P0001','forbidden: camera setup requires a current administrator','removed administrator denied');
reset role;
update users set removed_at=null where id='a5460002-0000-4000-8000-000000000001';
update agents set status='revoked' where id='a5460003-0000-4000-8000-000000000001';
select is(agent_phone_camera_setup_session('a5460003-0000-4000-8000-000000000001','a5460001-0000-4000-8000-000000000001',null),'null'::jsonb,'revoked runtime loses its session');
update agents set status='online' where id='a5460003-0000-4000-8000-000000000001';
update camera_setup.sessions set prepared_at=clock_timestamp()-interval '26 seconds'
 where request_id='a5460007-0000-4000-8000-000000000001';
select test_set_auth_uid('a5460002-0000-4000-8000-000000000001');
select throws_ok($$select phone_camera_setup_commit((test_phone_start()->>'id')::uuid,true)$$,
 'P0001','conflict: a fresh local preview must be prepared before saving','preparation cannot be saved after its fresh-frame deadline');
reset role;
update camera_setup.sessions set prepared_at=clock_timestamp() where request_id='a5460007-0000-4000-8000-000000000001';
insert into cameras(id,organization_id,label,connection_type,status,agent_ref)
 select ('a5460006-0000-4000-8000-' || lpad(n::text,12,'0'))::uuid,
 'a5460001-0000-4000-8000-000000000001','Other camera','rtsp','active','a5460003-0000-4000-8000-000000000002'
 from generate_series(2,3) n;
select test_set_auth_uid('a5460002-0000-4000-8000-000000000001');
select throws_ok($$select phone_camera_setup_commit((test_phone_start()->>'id')::uuid,true)$$,
 'P0001','conflict: camera allowance reached. Disconnect an existing camera or review Settings > Billing','capacity is rechecked at authoritative activation');
reset role;
select is((select status::text from cameras where id='a5460006-0000-4000-8000-000000000001'),'discovered','capacity refusal rolls back activation');
select is((select count(*)::int from zones where camera_id='a5460006-0000-4000-8000-000000000001'),0,'capacity refusal creates no area');
delete from cameras where id in ('a5460006-0000-4000-8000-000000000002','a5460006-0000-4000-8000-000000000003');
update cameras set ip_address='192.168.5.22' where id='a5460006-0000-4000-8000-000000000001';
select test_set_auth_uid('a5460002-0000-4000-8000-000000000001');
select throws_ok($$select phone_camera_setup_commit((test_phone_start()->>'id')::uuid,true)$$,
 'P0001','conflict: camera changed; check its preview again','changed endpoint cannot activate');
reset role;
update cameras set ip_address='192.168.5.2' where id='a5460006-0000-4000-8000-000000000001';
select test_set_auth_uid('a5460002-0000-4000-8000-000000000001');
select is(phone_camera_setup_commit((test_phone_start()->>'id')::uuid,true)->>'state','committed','camera activation commits after proof');
select is(phone_camera_setup_commit((test_phone_start()->>'id')::uuid,true)->>'state','committed','lost commit response returns receipt');
reset role;
select is((select room_id from cameras where id='a5460006-0000-4000-8000-000000000001'),'a5460005-0000-4000-8000-000000000001'::uuid,'correct room assigned');
select is((select count(*)::int from zones where camera_id='a5460006-0000-4000-8000-000000000001'),1,'one watched area after retry');
select is((select count(*)::int from inventory_changes where organization_id='a5460001-0000-4000-8000-000000000001'),0,'setup writes no stock');
select is((select count(*)::int from audit_log where organization_id='a5460001-0000-4000-8000-000000000001' and metadata->>'operation'='phone_camera_setup'),1,'one audit receipt');
update cameras set status='paused' where id='a5460006-0000-4000-8000-000000000001';
select test_set_auth_uid('a5460002-0000-4000-8000-000000000001');
select is(phone_camera_setup_commit((test_phone_start()->>'id')::uuid,true)->>'state','committed','replay still returns history after Pause');
select is((select status::text from cameras where id='a5460006-0000-4000-8000-000000000001'),'paused','commit replay never cancels explicit Pause');
select is(test_phone_start('a5460007-0000-4000-8000-000000000002')->>'state','armed','another setup can begin after completion');
reset role;
update camera_setup.sessions set created_at=clock_timestamp()-interval '6 minutes',expires_at=clock_timestamp()-interval '1 minute'
 where request_id='a5460007-0000-4000-8000-000000000002';
select test_set_auth_uid('a5460002-0000-4000-8000-000000000001');
select is(test_phone_start('a5460007-0000-4000-8000-000000000002')->>'state','expired','retry cannot extend session expiry');
select is(phone_camera_setup_session((test_phone_start('a5460007-0000-4000-8000-000000000002')->>'id')::uuid)->'endpoint','null'::jsonb,'expired session discloses no endpoint');
select throws_ok($$select phone_camera_setup_commit((test_phone_start('a5460007-0000-4000-8000-000000000002')->>'id')::uuid,true)$$,
 'P0001','conflict: camera setup expired; start again','expired session cannot save');
select is(test_phone_start('a5460007-0000-4000-8000-000000000003')->>'state','armed','expired session releases runtime setup slot');
select is(phone_camera_setup_revoke((test_phone_start('a5460007-0000-4000-8000-000000000003')->>'id')::uuid)->>'state','revoked','cancel revokes only this session');
select is(phone_camera_setup_revoke((test_phone_start('a5460007-0000-4000-8000-000000000003')->>'id')::uuid)->>'state','revoked','cancel retry is idempotent');
reset role;
select is(agent_phone_camera_setup_session('a5460003-0000-4000-8000-000000000001','a5460001-0000-4000-8000-000000000001',null),'null'::jsonb,'cancelled session no longer arms listener');
select ok((select bool_and(not (camera_setup.receipt(s) ?| array['nonce_hash','authorization_id','prepared_snapshot'])) from camera_setup.sessions s),'public receipts omit internal proof fields');
select * from finish();
rollback;
