-- Isolated, committed fixtures also used by the multi-session test. Never live data.
insert into organizations(id,name,vertical,plan,paid_camera_count,billing_status)
values('b9100000-0000-4000-8000-000000000001','Action claims fixture','other','pro',5,'active');
insert into auth.users(id,email) values('b9700000-0000-4000-8000-000000000001','action-claims@example.test');
insert into users(id,organization_id,email,name,role) values('b9700000-0000-4000-8000-000000000001',
  'b9100000-0000-4000-8000-000000000001','action-claims@example.test','Owner','owner');
insert into locations(id,organization_id,name) values('b9200000-0000-4000-8000-000000000001','b9100000-0000-4000-8000-000000000001','Building');
insert into agents(id,organization_id,name,token_hash,status) values('b9300000-0000-4000-8000-000000000001',
  'b9100000-0000-4000-8000-000000000001','Desktop','action-claim-test','online');
insert into rooms(id,organization_id,location_id,name) values('b9500000-0000-4000-8000-000000000001',
  'b9100000-0000-4000-8000-000000000001','b9200000-0000-4000-8000-000000000001','Pantry');
-- Claims tests exercise once-only changes to an already reviewed room product.
-- New product identities must wait for review (PM-548), not seed this fixture
-- as a side effect of the first automatic reading.
do $$ declare product_id uuid; begin
  insert into canonical_items(canonical_name,vertical,category,unit_of_measure)
    values('Action claims fixture Rice 1 kg','other','supplies','bag') returning id into product_id;
  insert into inventory_items(organization_id,room_id,canonical_item_id,display_name,quantity_on_hand)
    values('b9100000-0000-4000-8000-000000000001','b9500000-0000-4000-8000-000000000001',
      product_id,'Action claims fixture Rice 1 kg',0);
end $$;
insert into cameras(id,organization_id,label,connection_type,status,agent_ref,room_id,
  needs_credentials,frame_egress_acknowledged_at,frame_egress_acknowledged_by)
values('b9400000-0000-4000-8000-000000000001','b9100000-0000-4000-8000-000000000001','Camera','rtsp','active',
  'b9300000-0000-4000-8000-000000000001','b9500000-0000-4000-8000-000000000001',false,now(),'b9700000-0000-4000-8000-000000000001');
insert into zones(organization_id,camera_id,label,bounding_box)
values('b9100000-0000-4000-8000-000000000001','b9400000-0000-4000-8000-000000000001','Inventory area',
  '{"x":0.1,"y":0.1,"width":0.7,"height":0.8}');
insert into org_settings(organization_id,key,value) values
  ('b9100000-0000-4000-8000-000000000001','vision.auto_apply_enabled','true'),
  ('b9100000-0000-4000-8000-000000000001','vision.semantic_accepted_policy',jsonb_build_object(
    'model_id','sha256:'||repeat('a',64),'policy_id','sha256:'||repeat('b',64),'evaluation_receipt_sha256',repeat('c',64)));
insert into camera_attribution.areas(id,organization_id,room_id,counting_camera_id,agent_id,
  configuration_revision,acceptance_receipt_sha256,enabled)
values('b9800000-0000-4000-8000-000000000001','b9100000-0000-4000-8000-000000000001',
  'b9500000-0000-4000-8000-000000000001','b9400000-0000-4000-8000-000000000001','b9300000-0000-4000-8000-000000000001',
  camera_monitoring_config_revision('b9500000-0000-4000-8000-000000000001','{"x":0.1,"y":0.1,"width":0.7,"height":0.8}'),repeat('d',64),true);
insert into inference_results(id,organization_id,camera_id,agent_ref,source_room_id,captured_at,agent_request_id,
  summary,deltas,status,source_monitoring_box,monitoring_config_revision)
select ('b9600000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,'b9100000-0000-4000-8000-000000000001',
  'b9400000-0000-4000-8000-000000000001','b9300000-0000-4000-8000-000000000001','b9500000-0000-4000-8000-000000000001',
  now(),'action-claim-'||n,jsonb_build_object('contract','semantic-v1','semantic',jsonb_build_object(
    'product',jsonb_build_object('name','Rice','brand','Action claims fixture','variant','','size','1 kg','package_type','bag'),
    'quantity',2,'quantity_basis','package_count','direction','added',
    'model_id','sha256:'||repeat('a',64),'policy_id','sha256:'||repeat('b',64))),
  '[]'::jsonb,'pending','{"x":0.1,"y":0.1,"width":0.7,"height":0.8}'::jsonb,
  camera_monitoring_config_revision('b9500000-0000-4000-8000-000000000001','{"x":0.1,"y":0.1,"width":0.7,"height":0.8}')
from generate_series(1,8) n;
