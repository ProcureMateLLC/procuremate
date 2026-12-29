\i supabase/tests/setup.sql
begin;
select no_plan();
\ir fixtures/camera_reassociation.sql
select function_privs_are('public','reassociate_saved_camera',array['uuid','uuid','uuid','uuid','jsonb','jsonb','jsonb'],
 'anon',array[]::name[],'anonymous callers cannot reconnect');
select test_set_auth_uid(user_id) from test_make_org('ReconnectForeign');
select throws_ok($$select test_reconnect()$$,'P0001','not found: saved camera','a foreign owner cannot reconnect these cameras');
reset role;
insert into zones(organization_id,camera_id,label,bounding_box)
 values('b5610000-0000-4000-8000-000000000001','b5660000-0000-4000-8000-000000000001','Saved area','{"x":0.1,"y":0.1,"width":0.5,"height":0.5}');
select test_set_auth_uid('b5620000-0000-4000-8000-000000000002');
select throws_ok($$select test_reconnect()$$,'P0001','forbidden: admin access required to reconnect cameras','staff is denied');
select test_set_auth_uid('b5620000-0000-4000-8000-000000000001');
select throws_ok($$select * from camera_reassociations$$,'42501',null,'raw receipts are private');
reset role;
update agents set status='revoked' where id='b5630000-0000-4000-8000-000000000001';
select test_set_auth_uid('b5620000-0000-4000-8000-000000000001');
select throws_ok($$select test_reconnect()$$,'P0001','conflict: both cameras must belong to this linked Desktop','revoked helper is denied');
reset role;
update agents set status='offline' where id='b5630000-0000-4000-8000-000000000001';
update cameras set ip_address='192.168.5.22' where id='b5660000-0000-4000-8000-000000000002';
select test_set_auth_uid('b5620000-0000-4000-8000-000000000001');
select throws_ok($$select test_reconnect()$$,'P0001','conflict: camera details changed; refresh camera setup','stale discovery is denied');
reset role;
update cameras set ip_address='192.168.5.2' where id='b5660000-0000-4000-8000-000000000002';
insert into zones(organization_id,camera_id,label,bounding_box)
 values('b5610000-0000-4000-8000-000000000001','b5660000-0000-4000-8000-000000000002','Used area','{"x":0.1,"y":0.1,"width":0.5,"height":0.5}');
select test_set_auth_uid('b5620000-0000-4000-8000-000000000001');
select throws_ok($$select test_reconnect()$$,'P0001','conflict: choose an unused discovered camera','candidate history cannot be merged away');
reset role;
delete from zones where camera_id='b5660000-0000-4000-8000-000000000002';
select test_set_auth_uid('b5620000-0000-4000-8000-000000000001');
select lives_ok($$select test_reconnect()$$,'same helper reconnect commits');
select lives_ok($$select test_reconnect()$$,'lost response replays safely');
select throws_ok($$select public.agent_camera_reassociation_receipts('b5630000-0000-4000-8000-000000000001','b5610000-0000-4000-8000-000000000001')$$,
 '42501',null,'browser sessions cannot read helper receipts directly');
select throws_ok($$select test_reconnect('b5670000-0000-4000-8000-000000000002')$$,'P0001',
 'conflict: reconnect already completed or camera changed; refresh camera setup','different request cannot reuse a retired discovery');
select is((select ip_address from cameras where id='b5660000-0000-4000-8000-000000000001'),'192.168.5.2','saved ID receives new endpoint');
select is((select status::text from cameras where id='b5660000-0000-4000-8000-000000000001'),'paused','paused camera stays paused');
select is((select room_id from cameras where id='b5660000-0000-4000-8000-000000000001'),
 'b5650000-0000-4000-8000-000000000001'::uuid,'room is preserved');
select is((select bounding_box from zones where camera_id='b5660000-0000-4000-8000-000000000001'),
 '{"x":0.1,"y":0.1,"width":0.5,"height":0.5}'::jsonb,'saved watched area is preserved');
select is((select frame_egress_acknowledged_at from cameras where id='b5660000-0000-4000-8000-000000000001'),
 '2026-09-01'::timestamptz,'consent timestamp is preserved');
select throws_ok($$select restore_camera('b5660000-0000-4000-8000-000000000002')$$,'P0001',
 'conflict: this discovery was reconnected to a saved camera; refresh camera setup','alias cannot be restored');
select throws_ok($$update cameras set device_info='{}',ip_address='192.168.5.99' where id='b5660000-0000-4000-8000-000000000002'$$,
 'P0001','conflict: this discovery was reconnected to a saved camera; refresh camera setup','admin cannot erase the alias guard');
reset role;
select is(jsonb_array_length(public.agent_camera_reassociation_receipts('b5630000-0000-4000-8000-000000000001','b5610000-0000-4000-8000-000000000001')),1,'current endpoint returns one verified receipt');
select is(public.agent_camera_reassociation_receipts('b5630000-0000-4000-8000-000000000001','b5610000-0000-4000-8000-000000000099'),'[]'::jsonb,'foreign tenant gets no receipts');
update cameras set ip_address='192.168.5.44' where id='b5660000-0000-4000-8000-000000000001';
select is(public.agent_camera_reassociation_receipts('b5630000-0000-4000-8000-000000000001','b5610000-0000-4000-8000-000000000001'),'[]'::jsonb,'obsolete endpoint is never replayed');
update cameras set ip_address='192.168.5.2' where id='b5660000-0000-4000-8000-000000000001';
select test_set_auth_uid('b5620000-0000-4000-8000-000000000001');
select is(remove_camera_safely('b5660000-0000-4000-8000-000000000001')->>'disposition','removed','receipt is retained as history on removal');
reset role;
select is((select count(*)::int from camera_reassociations where organization_id='b5610000-0000-4000-8000-000000000001'),1,'one durable receipt');
select is((select count(*)::int from audit_log where organization_id='b5610000-0000-4000-8000-000000000001'
 and metadata->>'operation'='camera_reassociation'),1,'replay writes no duplicate audit');
select lives_ok($$delete from organizations where id='b5610000-0000-4000-8000-000000000001'$$,'organization purge cascades receipts and aliases');
select * from finish();
rollback;
