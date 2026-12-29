select set_config('request.jwt.claim.role','service_role',false);
insert into organizations(id,name,vertical,plan,paid_camera_count,billing_status)
 values('b5610000-0000-4000-8000-000000000001','Reconnect test','other','pro',5,'active');
insert into auth.users(id,email) values
 ('b5620000-0000-4000-8000-000000000001','reconnect-owner@example.test'),
 ('b5620000-0000-4000-8000-000000000002','reconnect-staff@example.test');
insert into users(id,organization_id,email,role) values
 ('b5620000-0000-4000-8000-000000000001','b5610000-0000-4000-8000-000000000001','reconnect-owner@example.test','owner'),
 ('b5620000-0000-4000-8000-000000000002','b5610000-0000-4000-8000-000000000001','reconnect-staff@example.test','staff');
insert into agents(id,organization_id,token_hash,status) values
 ('b5630000-0000-4000-8000-000000000001','b5610000-0000-4000-8000-000000000001','reconnect-test','online');
insert into locations(id,organization_id,name) values
 ('b5640000-0000-4000-8000-000000000001','b5610000-0000-4000-8000-000000000001','Building');
insert into rooms(id,organization_id,location_id,name) values
 ('b5650000-0000-4000-8000-000000000001','b5610000-0000-4000-8000-000000000001','b5640000-0000-4000-8000-000000000001','Pantry');
insert into cameras(id,organization_id,label,connection_type,status,agent_ref,ip_address,device_info)
 select ('b5660000-0000-4000-8000-' || lpad(n::text,12,'0'))::uuid,
 'b5610000-0000-4000-8000-000000000001','Camera','rtsp',
 (case when n=1 then 'paused' else 'discovered' end)::camera_status_t,
 'b5630000-0000-4000-8000-000000000001','192.168.5.' || n,
 jsonb_build_object('agent_identity','ip:192.168.5.' || n)
 from generate_series(1,3) n;
update cameras set room_id='b5650000-0000-4000-8000-000000000001',
 frame_egress_acknowledged_at='2026-09-01',frame_egress_acknowledged_by='b5620000-0000-4000-8000-000000000001'
 where id='b5660000-0000-4000-8000-000000000001';
create table public.test_reconnect_snapshots as select id, camera_reconnect_snapshot(c) snapshot
 from cameras c where organization_id='b5610000-0000-4000-8000-000000000001';
grant select on public.test_reconnect_snapshots to authenticated;
create function public.test_reconnect(p_request uuid default 'b5670000-0000-4000-8000-000000000001',
 p_candidate uuid default 'b5660000-0000-4000-8000-000000000002',
 p_saved uuid default 'b5660000-0000-4000-8000-000000000001') returns jsonb language sql as $$
 select public.reassociate_saved_camera(p_request,p_saved,p_candidate,
 'b5630000-0000-4000-8000-000000000001',
 (select snapshot from public.test_reconnect_snapshots where id=p_saved),
 (select snapshot from public.test_reconnect_snapshots where id=p_candidate),
 jsonb_build_object('identity_key',(select snapshot->>'agent_identity' from public.test_reconnect_snapshots where id=p_candidate),
 'ip',(select snapshot->>'ip_address' from public.test_reconnect_snapshots where id=p_candidate),
 'mac',(select snapshot->>'mac_address' from public.test_reconnect_snapshots where id=p_candidate),
 'onvif_epr',(select snapshot->>'onvif_epr' from public.test_reconnect_snapshots where id=p_candidate),
 'rtsp_port',554,'rtsp_scheme','rtsp','rtsp_path','/stream1'));
$$;
