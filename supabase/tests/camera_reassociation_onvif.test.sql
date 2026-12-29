\i supabase/tests/setup.sql
begin;
select no_plan();
\ir fixtures/camera_reassociation.sql
insert into cameras(id,organization_id,label,connection_type,status,agent_ref,ip_address,device_info)
 values('b5660000-0000-4000-8000-000000000004','b5610000-0000-4000-8000-000000000001',
 'Other saved camera','rtsp','paused','b5630000-0000-4000-8000-000000000001','192.168.5.4',
 '{"agent_identity":"ip:192.168.5.4"}');
update cameras set device_info='{"agent_identity":"onvif:urn:uuid:camera-two","onvif_epr":"urn:uuid:camera-two"}',
 onvif_service_url='http://192.168.5.2/onvif/device_service'
 where id='b5660000-0000-4000-8000-000000000002';
update cameras set mac_address='AA:BB:CC:DD:EE:02',
 device_info='{"agent_identity":"mac:AA:BB:CC:DD:EE:02","onvif_epr":"urn:uuid:camera-three"}',
 onvif_service_url='http://192.168.5.3/onvif/device_service'
 where id='b5660000-0000-4000-8000-000000000003';
delete from test_reconnect_snapshots;
insert into test_reconnect_snapshots select id,camera_reconnect_snapshot(c) from cameras c
 where organization_id='b5610000-0000-4000-8000-000000000001';
select test_set_auth_uid('b5620000-0000-4000-8000-000000000001');
select lives_ok($$select test_reconnect()$$,'ONVIF identity without a MAC reconnects');
select lives_ok($$select test_reconnect('b5670000-0000-4000-8000-000000000002',
 'b5660000-0000-4000-8000-000000000003','b5660000-0000-4000-8000-000000000004')$$,
 'MAC and ONVIF identity reconnect together');
select is((select device_info->>'onvif_epr' from cameras where id='b5660000-0000-4000-8000-000000000001'),
 'urn:uuid:camera-two','saved ONVIF identity is retained');
select is((select device_info->>'onvif_epr' from cameras where id='b5660000-0000-4000-8000-000000000004'),
 'urn:uuid:camera-three','MAC precedence does not discard ONVIF identity');
reset role;
select is(jsonb_array_length(agent_camera_reassociation_receipts(
 'b5630000-0000-4000-8000-000000000001','b5610000-0000-4000-8000-000000000001')),2,
 'both reconnects are recoverable from authenticated helper receipts');
select * from finish();
rollback;
