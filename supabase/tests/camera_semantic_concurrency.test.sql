\i supabase/tests/setup.sql
create extension if not exists dblink with schema extensions;
select plan(23);
select set_config('request.jwt.claim.role','service_role',false);

-- Committed isolated fixture: the competing sessions must see these rows.
delete from inference_results where organization_id='a9100000-0000-4000-8000-000000000001';
delete from organizations where id='a9100000-0000-4000-8000-000000000001';
delete from canonical_items where id='a9800000-0000-4000-8000-000000000001';
insert into organizations(id,name,vertical,plan,paid_camera_count,billing_status) values('a9100000-0000-4000-8000-000000000001','Semantic concurrency test','other','pro',5,'active');
insert into auth.users(id,email) values('a9700000-0000-4000-8000-000000000001','semantic-race@example.test') on conflict(id) do nothing;
insert into users(id,organization_id,email,name,role) values('a9700000-0000-4000-8000-000000000001',
  'a9100000-0000-4000-8000-000000000001','semantic-race@example.test','Owner','owner');
insert into locations(id,organization_id,name) values('a9200000-0000-4000-8000-000000000001','a9100000-0000-4000-8000-000000000001','Building');
insert into agents(id,organization_id,name,token_hash,status) values('a9300000-0000-4000-8000-000000000001','a9100000-0000-4000-8000-000000000001','Desktop','semantic-concurrent-test','online');
insert into cameras(id,organization_id,label,connection_type,status,agent_ref,needs_credentials,frame_egress_acknowledged_at,frame_egress_acknowledged_by)
  values('a9400000-0000-4000-8000-000000000001','a9100000-0000-4000-8000-000000000001','Camera','rtsp','active','a9300000-0000-4000-8000-000000000001',false,now(),'a9700000-0000-4000-8000-000000000001');
insert into rooms (id, organization_id, location_id, name) values
    ('a9500000-0000-4000-8000-000000000001', 'a9100000-0000-4000-8000-000000000001', 'a9200000-0000-4000-8000-000000000001', 'Pantry');
  update public.cameras set room_id='a9500000-0000-4000-8000-000000000001' where id='a9400000-0000-4000-8000-000000000001';
insert into zones(organization_id,camera_id,label,bounding_box)
  values('a9100000-0000-4000-8000-000000000001','a9400000-0000-4000-8000-000000000001','Inventory area','{"x":0.1,"y":0.1,"width":0.7,"height":0.8}');
insert into org_settings(organization_id,key,value) values
  ('a9100000-0000-4000-8000-000000000001','vision.auto_apply_enabled','true'),
  ('a9100000-0000-4000-8000-000000000001','vision.semantic_accepted_policy',jsonb_build_object(
    'model_id','sha256:'||repeat('a',64),'policy_id','sha256:'||repeat('b',64),'evaluation_receipt_sha256',repeat('c',64)));
create temp table semantic_race_catalog_before as select count(*) as products from canonical_items;
insert into inference_results(id,organization_id,camera_id,agent_ref,source_room_id,captured_at,agent_request_id,
  summary,deltas,status,source_monitoring_box,monitoring_config_revision)
select event_id,'a9100000-0000-4000-8000-000000000001','a9400000-0000-4000-8000-000000000001',
  'a9300000-0000-4000-8000-000000000001','a9500000-0000-4000-8000-000000000001',now(),event_id::text,
  jsonb_build_object('contract','semantic-v1','semantic',jsonb_build_object(
    'product',jsonb_build_object('name',product_name,'brand','Semantic race','variant','','size','1 kg','package_type','bag'),
    'quantity',quantity,'quantity_basis','package_count','direction','added',
    'model_id','sha256:'||repeat('a',64),'policy_id','sha256:'||repeat('b',64))),
  '[]'::jsonb,'pending','{"x":0.1,"y":0.1,"width":0.7,"height":0.8}'::jsonb,
  public.camera_monitoring_config_revision('a9500000-0000-4000-8000-000000000001','{"x":0.1,"y":0.1,"width":0.7,"height":0.8}')
from (values
  ('a9600000-0000-4000-8000-000000000001'::uuid,2,'Rice'),
  ('a9600000-0000-4000-8000-000000000002'::uuid,4,'Rice'),
  ('a9600000-0000-4000-8000-000000000003'::uuid,2,'Oats'),
  ('a9600000-0000-4000-8000-000000000004'::uuid,4,'Oats')) as events(event_id,quantity,product_name);

-- CI runs PostgreSQL 17 beside the runner's default cluster. Connect back to
-- this server's port instead of silently assuming 5432.
-- First race: an accepted policy still cannot establish an unseen identity.
select extensions.dblink_connect('unseen_first',format('dbname=%L port=%s',current_database(),current_setting('port')));
select extensions.dblink_connect('unseen_replay',format('dbname=%L port=%s',current_database(),current_setting('port')));
select extensions.dblink_connect('unseen_new',format('dbname=%L port=%s',current_database(),current_setting('port')));
select extensions.dblink_exec('unseen_first', 'set request.jwt.claim.role = service_role; set statement_timeout = ''15s''; begin');
select extensions.dblink_exec('unseen_replay', 'set request.jwt.claim.role = service_role; set statement_timeout = ''15s''');
select extensions.dblink_exec('unseen_new', 'set request.jwt.claim.role = service_role; set statement_timeout = ''15s''');
select * from extensions.dblink('unseen_first', $$select public.apply_inference_result('a9600000-0000-4000-8000-000000000003')$$) as applied(result text);
select extensions.dblink_send_query('unseen_replay', $$select public.apply_inference_result('a9600000-0000-4000-8000-000000000003')$$);
select extensions.dblink_send_query('unseen_new', $$select public.apply_inference_result('a9600000-0000-4000-8000-000000000004')$$);
select pg_sleep(0.1);
select is(extensions.dblink_is_busy('unseen_replay'),1,'unseen-product replay waits for the first event transaction');
select is(extensions.dblink_is_busy('unseen_new'),1,'distinct unseen-product addition waits for the first gate transaction');
select extensions.dblink_exec('unseen_first','commit');
select * from extensions.dblink_get_result('unseen_replay') as applied(result text);
select * from extensions.dblink_get_result('unseen_new') as applied(result text);
select is((select count(*)::integer from inference_results
  where id in ('a9600000-0000-4000-8000-000000000003','a9600000-0000-4000-8000-000000000004')
    and status='needs_review' and summary->>'review_reason'='product_identity_unreviewed'
    and not (summary ? 'receipt')),2,'concurrent unseen additions remain review-only without applied receipts');
select is((select count(*)::integer from inference_results
  where id in ('a9600000-0000-4000-8000-000000000003','a9600000-0000-4000-8000-000000000004')
    and pending_deltas=jsonb_build_array(jsonb_build_object(
      'source_index',0,'class_name','Semantic race Oats 1 kg',
      'quantity',(summary->'semantic'->>'quantity')::integer,
      'quantity_basis','package_count','unit_name','bag'))),2,
  'each unseen addition retains exactly one measured proposal without an invented item suggestion');
select is((select count(*) from canonical_items),(select products from semantic_race_catalog_before),
  'concurrent unseen additions create no canonical product');
select is((select count(*)::integer from inventory_items where organization_id='a9100000-0000-4000-8000-000000000001'),0,
  'concurrent unseen additions create no room stock');
select is((select count(*)::integer from inventory_changes where organization_id='a9100000-0000-4000-8000-000000000001'),0,
  'concurrent unseen additions and replay create no Activity entries');
select is((select count(*)::integer from item_identifiers where organization_id='a9100000-0000-4000-8000-000000000001'),0,
  'concurrent unseen additions establish no identity binding');
select is((select count(*)::integer from org_item_aliases where organization_id='a9100000-0000-4000-8000-000000000001'),0,
  'concurrent unseen additions establish no product alias');
select extensions.dblink_disconnect('unseen_first');
select extensions.dblink_disconnect('unseen_replay');
select extensions.dblink_disconnect('unseen_new');

-- Second race: a person already established this exact room product and unit.
insert into canonical_items(id,canonical_name,vertical,category,unit_of_measure)
  values('a9800000-0000-4000-8000-000000000001','Semantic race Rice 1 kg','other','supplies','bag');
insert into inventory_items(id,organization_id,room_id,canonical_item_id,display_name,quantity_on_hand,created_at)
  values('a9900000-0000-4000-8000-000000000001','a9100000-0000-4000-8000-000000000001',
    'a9500000-0000-4000-8000-000000000001','a9800000-0000-4000-8000-000000000001','Semantic race Rice 1 kg',0,now()-interval '1 day');
select extensions.dblink_connect('semantic_first',format('dbname=%L port=%s',current_database(),current_setting('port')));
select extensions.dblink_connect('semantic_replay',format('dbname=%L port=%s',current_database(),current_setting('port')));
select extensions.dblink_connect('semantic_new',format('dbname=%L port=%s',current_database(),current_setting('port')));
select extensions.dblink_exec('semantic_first', 'set request.jwt.claim.role = service_role; set statement_timeout = ''15s''; begin');
select extensions.dblink_exec('semantic_replay', 'set request.jwt.claim.role = service_role; set statement_timeout = ''15s''');
select extensions.dblink_exec('semantic_new', 'set request.jwt.claim.role = service_role; set statement_timeout = ''15s''');
select * from extensions.dblink('semantic_first', $$select public.apply_inference_result('a9600000-0000-4000-8000-000000000001')$$) as applied(result text);
select extensions.dblink_send_query('semantic_replay', $$select public.apply_inference_result('a9600000-0000-4000-8000-000000000001')$$);
select extensions.dblink_send_query('semantic_new', $$select public.apply_inference_result('a9600000-0000-4000-8000-000000000002')$$);
select pg_sleep(0.1);
select is(extensions.dblink_is_busy('semantic_replay'),1,'concurrent replay waits for the first event transaction');
select is(extensions.dblink_is_busy('semantic_new'),1,'distinct established-product addition waits for the first gate transaction');
select extensions.dblink_exec('semantic_first','commit');
select * from extensions.dblink_get_result('semantic_replay') as applied(result text);
select * from extensions.dblink_get_result('semantic_new') as applied(result text);
select is((select count(*)::integer from inventory_items where organization_id='a9100000-0000-4000-8000-000000000001'),1,
  'concurrent established-product additions reuse the existing room row');
select is((select quantity_on_hand from inventory_items where organization_id='a9100000-0000-4000-8000-000000000001'),6,
  'each distinct addition counts once and the replay adds nothing');
select is((select count(*)::integer from inventory_changes where organization_id='a9100000-0000-4000-8000-000000000001'),2,
  'two distinct events produce exactly two Activity entries');
select is((select count(*)::integer from item_identifiers where organization_id='a9100000-0000-4000-8000-000000000001'),1,
  'concurrent established-product additions create one identity binding');
select is((select count(*)::integer from inference_results
  where id in ('a9600000-0000-4000-8000-000000000001','a9600000-0000-4000-8000-000000000002')
    and status='approved' and pending_deltas='[]'::jsonb),2,
  'both distinct established-product additions are approved');
select is((select count(*)::integer from inference_results ir
  join inventory_changes ic on ic.id::text=ir.summary->'receipt'->>'change_id'
    and ic.inference_result_id=ir.id and ic.organization_id=ir.organization_id
    and ic.inventory_item_id='a9900000-0000-4000-8000-000000000001'
    and ic.quantity_delta=(ir.summary->'semantic'->>'quantity')::integer
  where ir.id in ('a9600000-0000-4000-8000-000000000001','a9600000-0000-4000-8000-000000000002')
    and ir.summary->'receipt'->>'canonical_item_id'='a9800000-0000-4000-8000-000000000001'
    and ir.summary->'receipt'->>'inventory_item_id'='a9900000-0000-4000-8000-000000000001'),2,
  'each receipt links its own ledger change to the established room product');
select is((select count(*) from canonical_items),(select products+1 from semantic_race_catalog_before),
  'only the explicitly established canonical product was created');

select extensions.dblink_disconnect('semantic_first');
select extensions.dblink_disconnect('semantic_replay');
select extensions.dblink_disconnect('semantic_new');

-- Counted observations race on the same starting count. One write wins; both
-- a transport replay and another result describing that transition add nothing.
update org_settings set value=value || jsonb_build_object(
  'camera_id','a9400000-0000-4000-8000-000000000001',
  'room_id','a9500000-0000-4000-8000-000000000001',
  'config_revision',public.camera_monitoring_config_revision('a9500000-0000-4000-8000-000000000001',
    '{"x":0.1,"y":0.1,"width":0.7,"height":0.8}'))
where organization_id='a9100000-0000-4000-8000-000000000001' and key='vision.semantic_accepted_policy';
insert into inference_results(id,organization_id,camera_id,agent_ref,source_room_id,captured_at,
  agent_request_id,summary,deltas,status,source_monitoring_box,monitoring_config_revision)
select event_id,r.organization_id,r.camera_id,r.agent_ref,r.source_room_id,now(),event_id::text,
  jsonb_build_object('contract','semantic-v1','semantic',(r.summary->'semantic')||'{"quantity":1}',
    'observed_label',jsonb_build_object('visible_text','Semantic race Rice 1 kg','identity_readable',true),
    'quantity_evidence',jsonb_build_object('kind','individual','packages_moved',1,'units_per_package',1,
      'label_text','','before',6,'after',7),
    'catalog_selection',jsonb_build_object('contract','room-catalog-v1','status','matched',
      'inventory_item_id','a9900000-0000-4000-8000-000000000001',
      'snapshot_id',camera_attribution.room_product_catalog(r.organization_id,r.source_room_id)->>'snapshot_id')),
  '[]'::jsonb,'pending',r.source_monitoring_box,r.monitoring_config_revision
from inference_results r cross join (values
  ('a9600000-0000-4000-8000-000000000005'::uuid),('a9600000-0000-4000-8000-000000000006'::uuid)) events(event_id)
where r.id='a9600000-0000-4000-8000-000000000001';
select extensions.dblink_connect('counted_first',format('dbname=%L port=%s',current_database(),current_setting('port')));
select extensions.dblink_connect('counted_replay',format('dbname=%L port=%s',current_database(),current_setting('port')));
select extensions.dblink_connect('counted_new',format('dbname=%L port=%s',current_database(),current_setting('port')));
select extensions.dblink_exec('counted_first','set request.jwt.claim.role=service_role; set statement_timeout=''15s''; begin');
select extensions.dblink_exec('counted_replay','set request.jwt.claim.role=service_role; set statement_timeout=''15s''');
select extensions.dblink_exec('counted_new','set request.jwt.claim.role=service_role; set statement_timeout=''15s''');
select * from extensions.dblink('counted_first',$$select public.apply_inference_result('a9600000-0000-4000-8000-000000000005')$$) as applied(result text);
select extensions.dblink_send_query('counted_replay',$$select public.apply_inference_result('a9600000-0000-4000-8000-000000000005')$$);
select extensions.dblink_send_query('counted_new',$$select public.apply_inference_result('a9600000-0000-4000-8000-000000000006')$$);
select pg_sleep(0.1);
select is(extensions.dblink_is_busy('counted_replay'),1,'counted replay waits for the first writer');
select is(extensions.dblink_is_busy('counted_new'),1,'duplicate transition waits for the first writer');
select extensions.dblink_exec('counted_first','commit');
select * from extensions.dblink_get_result('counted_replay') as applied(result text);
select * from extensions.dblink_get_result('counted_new') as applied(result text);
select is((select quantity_on_hand from inventory_items where id='a9900000-0000-4000-8000-000000000001'),7,
  'concurrent duplicate transitions change six to seven only once');
select is((select count(*)::integer from inventory_changes where inference_result_id in
  ('a9600000-0000-4000-8000-000000000005','a9600000-0000-4000-8000-000000000006')),1,
  'concurrent duplicate transitions produce one ledger entry');
select is((select summary->>'review_reason' from inference_results where id='a9600000-0000-4000-8000-000000000006'),
  'quantity_state_conflict','the duplicate remains a count conflict, not another approval');
select extensions.dblink_disconnect('counted_first');
select extensions.dblink_disconnect('counted_replay');
select extensions.dblink_disconnect('counted_new');
create temp table semantic_race_products as select canonical_item_id from inventory_items where organization_id='a9100000-0000-4000-8000-000000000001';
delete from inference_results where organization_id='a9100000-0000-4000-8000-000000000001';
delete from organizations where id='a9100000-0000-4000-8000-000000000001';
delete from canonical_items where id in(select canonical_item_id from semantic_race_products);
delete from auth.users where id='a9700000-0000-4000-8000-000000000001';
select * from finish();
