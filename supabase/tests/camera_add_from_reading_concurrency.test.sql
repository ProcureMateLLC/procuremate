-- add_camera_reading_to_room under concurrency (20261012180000). Real competing
-- sessions over dblink, so the fixture is committed and removed at the end.
-- 1. Two adds of one reading: exactly one row and one change; the second is told
--    the reading was already reviewed (its row lock re-check sees it decided).
-- 2. An add holding the inventory lock and a person adding the same product to the
--    same room by hand: the hand add waits, then fails on the room's unique row,
--    and the room keeps one row with the add's shelf count.
-- 3. The reverse: a hand add that commits first makes the waiting add refuse
--    instead of merging its shelf count into that row.
\i supabase/tests/setup.sql
create extension if not exists dblink with schema extensions;
select plan(15);
select set_config('request.jwt.claim.role','service_role',false);

delete from inference_results where organization_id='ad100000-0000-4000-8000-000000000001';
delete from organizations where id='ad100000-0000-4000-8000-000000000001';
delete from canonical_items where id in ('ad800000-0000-4000-8000-000000000001',
  'ad800000-0000-4000-8000-000000000002','ad800000-0000-4000-8000-000000000003');
insert into organizations(id,name,vertical,plan,paid_camera_count,billing_status)
  values('ad100000-0000-4000-8000-000000000001','Add from reading concurrency','other','pro',5,'active');
insert into auth.users(id,email) values('ad700000-0000-4000-8000-000000000001','add-race@example.test')
  on conflict(id) do nothing;
insert into users(id,organization_id,email,name,role) values('ad700000-0000-4000-8000-000000000001',
  'ad100000-0000-4000-8000-000000000001','add-race@example.test','Owner','owner');
insert into locations(id,organization_id,name)
  values('ad200000-0000-4000-8000-000000000001','ad100000-0000-4000-8000-000000000001','Building');
insert into agents(id,organization_id,name,token_hash,status) values('ad300000-0000-4000-8000-000000000001',
  'ad100000-0000-4000-8000-000000000001','Desktop','add-from-reading-concurrency','online');
insert into cameras(id,organization_id,label,connection_type,status,agent_ref,needs_credentials,
  frame_egress_acknowledged_at,frame_egress_acknowledged_by)
  values('ad400000-0000-4000-8000-000000000001','ad100000-0000-4000-8000-000000000001','Camera','rtsp','active',
    'ad300000-0000-4000-8000-000000000001',false,now(),'ad700000-0000-4000-8000-000000000001');
insert into rooms(id,organization_id,location_id,name) values('ad500000-0000-4000-8000-000000000001',
  'ad100000-0000-4000-8000-000000000001','ad200000-0000-4000-8000-000000000001','Supply room');
update public.cameras set room_id='ad500000-0000-4000-8000-000000000001'
  where id='ad400000-0000-4000-8000-000000000001';
insert into zones(organization_id,camera_id,label,bounding_box)
  values('ad100000-0000-4000-8000-000000000001','ad400000-0000-4000-8000-000000000001','Inventory area',
    '{"x":0.1,"y":0.1,"width":0.7,"height":0.8}');
insert into canonical_items(id,canonical_name,vertical,category,unit_of_measure) values
  ('ad800000-0000-4000-8000-000000000001','Race Mouthwash','other','supplies','each'),
  ('ad800000-0000-4000-8000-000000000002','Race Floss','other','supplies','each'),
  ('ad800000-0000-4000-8000-000000000003','Race Rinse','other','supplies','each');
-- Three not_on_list readings already waiting for a person.
insert into inference_results(id,organization_id,camera_id,agent_ref,source_room_id,captured_at,agent_request_id,
  summary,deltas,pending_deltas,status,source_monitoring_box,monitoring_config_revision)
select event_id,'ad100000-0000-4000-8000-000000000001','ad400000-0000-4000-8000-000000000001',
  'ad300000-0000-4000-8000-000000000001','ad500000-0000-4000-8000-000000000001',now(),event_id::text,
  jsonb_build_object('contract','semantic-v1','event_type','product_change','semantic',jsonb_build_object(
    'product',jsonb_build_object('name','Mouthwash','brand','Race','variant','','size','','package_type','bottle'),
    'quantity',1,'quantity_basis','package_count','direction','taken',
    'model_id','sha256:'||repeat('a',64),'policy_id','sha256:'||repeat('b',64)),
    'catalog_selection',jsonb_build_object('contract','room-catalog-v1','snapshot_id','sha256:'||repeat('d',64),
      'status','not_on_list','inventory_item_id',null),
    'review_reason','semantic_policy_not_accepted'),
  '[{"class_name":"Race Mouthwash","quantity":-1,"quantity_basis":"package_count"}]',
  '[{"source_index":0,"class_name":"Race Mouthwash","quantity":-1,"quantity_basis":"package_count","unit_name":"bottle"}]',
  'needs_review','{"x":0.1,"y":0.1,"width":0.7,"height":0.8}'::jsonb,
  public.camera_monitoring_config_revision('ad500000-0000-4000-8000-000000000001','{"x":0.1,"y":0.1,"width":0.7,"height":0.8}')
from (values ('ad600000-0000-4000-8000-000000000001'::uuid),('ad600000-0000-4000-8000-000000000002'::uuid),
  ('ad600000-0000-4000-8000-000000000003'::uuid)) as events(event_id);

-- CI runs PostgreSQL 17 beside the runner's default cluster: connect back to this
-- server's port. Every competing session is the organization's owner.
select extensions.dblink_connect(name,format('dbname=%L port=%s',current_database(),current_setting('port')))
  from unnest(array['add_first','add_second','by_hand']) name;
select extensions.dblink_exec(name,$$set request.jwt.claim.sub='ad700000-0000-4000-8000-000000000001';
  set request.jwt.claim.role=authenticated; set statement_timeout='15s'$$)
  from unnest(array['add_first','add_second','by_hand']) name;

-- 1. Two adds of the same reading.
select extensions.dblink_exec('add_first','begin');
select * from extensions.dblink('add_first',$$select public.add_camera_reading_to_room(
  'ad600000-0000-4000-8000-000000000001','ad800000-0000-4000-8000-000000000001','Race Mouthwash',4)$$)
  as added(item uuid);
select extensions.dblink_send_query('add_second',$$select public.add_camera_reading_to_room(
  'ad600000-0000-4000-8000-000000000001','ad800000-0000-4000-8000-000000000001','Race Mouthwash',9)$$);
select pg_sleep(0.2);
select is(extensions.dblink_is_busy('add_second'),1,'a second add of the same reading waits for the first');
select extensions.dblink_exec('add_first','commit');
select * from extensions.dblink_get_result('add_second',false) as added(item uuid);
select matches(extensions.dblink_error_message('add_second'),'conflict: result not awaiting review',
  'the second add is told the reading was already reviewed');
select * from extensions.dblink_get_result('add_second',false) as done(item uuid);
select is((select count(*)::integer from inventory_items where organization_id='ad100000-0000-4000-8000-000000000001'
  and canonical_item_id='ad800000-0000-4000-8000-000000000001'),1,'two adds of one reading make one row');
select is((select quantity_on_hand from inventory_items where organization_id='ad100000-0000-4000-8000-000000000001'
  and canonical_item_id='ad800000-0000-4000-8000-000000000001'),4,'the row holds the first add''s shelf count');
select is((select count(*)::integer from inventory_changes ic join inventory_items ii on ii.id=ic.inventory_item_id
  where ii.organization_id='ad100000-0000-4000-8000-000000000001'
    and ii.canonical_item_id='ad800000-0000-4000-8000-000000000001'),1,'and one manual change');
select is((select status||'/'||(summary->>'review_resolution') from inference_results
  where id='ad600000-0000-4000-8000-000000000001'),'rejected/added_to_room','the reading closed once, as added');

-- 2. The add holds the inventory lock; a person adds the same product by hand.
select extensions.dblink_exec('add_first','begin');
select * from extensions.dblink('add_first',$$select public.add_camera_reading_to_room(
  'ad600000-0000-4000-8000-000000000002','ad800000-0000-4000-8000-000000000002','Race Floss',6)$$)
  as added(item uuid);
select extensions.dblink_send_query('by_hand',$$select public.create_inventory_item(
  'ad800000-0000-4000-8000-000000000002','Race Floss by hand',2,'manual',null,
  'ad500000-0000-4000-8000-000000000001')$$);
select pg_sleep(0.2);
select is(extensions.dblink_is_busy('by_hand'),1,'a hand add of the same product waits for the add');
select extensions.dblink_exec('add_first','commit');
select * from extensions.dblink_get_result('by_hand',false) as created(item uuid);
select matches(extensions.dblink_error_message('by_hand'),'inventory_items_org_canonical_room_uidx',
  'the hand add then meets the room''s one row and fails instead of making a second');
select * from extensions.dblink_get_result('by_hand',false) as done(item uuid);
select is((select count(*)::integer || '/' || max(quantity_on_hand) from inventory_items
  where organization_id='ad100000-0000-4000-8000-000000000001'
    and canonical_item_id='ad800000-0000-4000-8000-000000000002' and removed_at is null),'1/6',
  'the room keeps one row with the add''s shelf count');

-- 3. A hand add that commits first: the waiting add refuses instead of merging.
select extensions.dblink_exec('by_hand','begin');
select * from extensions.dblink('by_hand',$$select public.create_inventory_item(
  'ad800000-0000-4000-8000-000000000003','Race Rinse by hand',5,'manual',null,
  'ad500000-0000-4000-8000-000000000001')$$) as created(item uuid);
select extensions.dblink_send_query('add_second',$$select public.add_camera_reading_to_room(
  'ad600000-0000-4000-8000-000000000003','ad800000-0000-4000-8000-000000000003','Race Rinse',8)$$);
select pg_sleep(0.2);
select is(extensions.dblink_is_busy('add_second'),1,'an add waits for an open hand add of the same product');
select extensions.dblink_exec('by_hand','commit');
select * from extensions.dblink_get_result('add_second',false) as added(item uuid);
select matches(extensions.dblink_error_message('add_second'),'conflict: product already on room list',
  'the add then refuses: the product is on the room''s list');
select * from extensions.dblink_get_result('add_second',false) as done(item uuid);
select is((select count(*)::integer || '/' || max(quantity_on_hand) from inventory_items
  where organization_id='ad100000-0000-4000-8000-000000000001'
    and canonical_item_id='ad800000-0000-4000-8000-000000000003' and removed_at is null),'1/5',
  'the hand add''s count is not merged with the shelf count');
select is((select status from inference_results where id='ad600000-0000-4000-8000-000000000003'),'needs_review',
  'the refused reading still waits for a person');
select is((select count(*)::integer from inventory_changes
  where organization_id='ad100000-0000-4000-8000-000000000001'
    and inference_result_id is not null),0,'no camera change was applied in any race');
select is((select count(*)::integer from org_item_aliases
  where organization_id='ad100000-0000-4000-8000-000000000001'),0,'no race taught an alias');

select extensions.dblink_disconnect(name) from unnest(array['add_first','add_second','by_hand']) name;
delete from inference_results where organization_id='ad100000-0000-4000-8000-000000000001';
delete from organizations where id='ad100000-0000-4000-8000-000000000001';
delete from canonical_items where id in ('ad800000-0000-4000-8000-000000000001',
  'ad800000-0000-4000-8000-000000000002','ad800000-0000-4000-8000-000000000003');
delete from auth.users where id='ad700000-0000-4000-8000-000000000001';
select * from finish();
