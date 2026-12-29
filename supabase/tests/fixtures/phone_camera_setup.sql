select set_config('request.jwt.claim.role','service_role',false);
insert into organizations(id,name,vertical,plan,paid_camera_count,billing_status)
 values('a5460001-0000-4000-8000-000000000001','Phone setup','other','pro',1,'active');
insert into auth.users(id,email) values
 ('a5460002-0000-4000-8000-000000000001','phone-owner@example.test'),
 ('a5460002-0000-4000-8000-000000000002','phone-staff@example.test');
insert into users(id,organization_id,email,role) values
 ('a5460002-0000-4000-8000-000000000001','a5460001-0000-4000-8000-000000000001','phone-owner@example.test','owner'),
 ('a5460002-0000-4000-8000-000000000002','a5460001-0000-4000-8000-000000000001','phone-staff@example.test','staff');
insert into agents(id,organization_id,token_hash,status) values
 ('a5460003-0000-4000-8000-000000000001','a5460001-0000-4000-8000-000000000001','phone-helper','online'),
 ('a5460003-0000-4000-8000-000000000002','a5460001-0000-4000-8000-000000000001','phone-other-helper','online');
insert into locations(id,organization_id,name) values
 ('a5460004-0000-4000-8000-000000000001','a5460001-0000-4000-8000-000000000001','Building');
insert into rooms(id,organization_id,location_id,name) values
 ('a5460005-0000-4000-8000-000000000001','a5460001-0000-4000-8000-000000000001','a5460004-0000-4000-8000-000000000001','Pantry');
insert into cameras(id,organization_id,label,connection_type,status,agent_ref,ip_address,device_info)
 values('a5460006-0000-4000-8000-000000000001','a5460001-0000-4000-8000-000000000001','Camera','rtsp','discovered',
 'a5460003-0000-4000-8000-000000000001','192.168.5.2','{"agent_identity":"ip:192.168.5.2"}');
create function public.test_phone_start(p_request uuid default 'a5460007-0000-4000-8000-000000000001')
 returns jsonb language sql as $$
 select public.phone_camera_setup_start(p_request,'a5460003-0000-4000-8000-000000000001',repeat('a',64));
$$;
create function public.test_phone_update(p_action text,p_payload jsonb) returns jsonb language sql as $$
 select public.agent_phone_camera_setup_update(
 'a5460003-0000-4000-8000-000000000001','a5460001-0000-4000-8000-000000000001',
 (select id from camera_setup.sessions where request_id='a5460007-0000-4000-8000-000000000001'),p_action,p_payload);
$$;
