\i supabase/tests/setup.sql
begin;
select no_plan();

-- Each scenario resets with savepoints; fixtures stay inside this transaction.
do $$
declare o uuid; u uuid; ob uuid; ub uuid; l uuid; lb uuid; ci uuid; staff uuid;
begin
  perform set_config('request.jwt.claim.role','service_role',true);
  select org_id,user_id into o,u from test_make_camera_org('stock_v2');
  select org_id,user_id into ob,ub from test_make_camera_org('stock_v2_other');
  perform set_config('test.v2.org',o::text,true);
  perform set_config('test.v2.owner',u::text,true);
  perform set_config('test.v2.other_owner',ub::text,true);
  insert into locations(organization_id,name) values(o,'Main') returning id into l;
  insert into locations(organization_id,name) values(ob,'Other') returning id into lb;
  insert into rooms(id,organization_id,location_id,name) values
    ('aa100000-0000-4000-8000-000000000001',o,l,'Pantry'),
    ('aa100000-0000-4000-8000-000000000002',o,l,'Office'),
    ('aa100000-0000-4000-8000-000000000003',ob,lb,'Other pantry');
  insert into agents(id,organization_id,token_hash,status,last_heartbeat_at)
    values('aa200000-0000-4000-8000-000000000001',o,'synthetic-stock-v2','online',clock_timestamp());
  insert into cameras(id,organization_id,label,connection_type,status,agent_ref,room_id,
    frame_egress_acknowledged_at,frame_egress_acknowledged_by)
    select id,o,'Pantry',connection_type::public.camera_connection_t,'active','aa200000-0000-4000-8000-000000000001',
      'aa100000-0000-4000-8000-000000000001',now(),u
    from (values
      ('aa300000-0000-4000-8000-000000000001'::uuid,'rtsp'::text),
      ('aa300000-0000-4000-8000-000000000002'::uuid,'rtsp'::text),
      ('aa300000-0000-4000-8000-000000000003'::uuid,'webcam'::text)) x(id,connection_type);
  insert into zones(organization_id,camera_id,label,bounding_box)
    select o,id,'Inventory area','{"x":0,"y":0,"width":0.5,"height":0.5}'::jsonb
    from cameras where organization_id=o;
  insert into canonical_items(canonical_name,vertical,category,unit_of_measure)
    values('Canonical rice','other','supplies','bag') returning id into ci;
  insert into inventory_items(id,organization_id,room_id,display_name,quantity_on_hand,canonical_item_id,unit)
    select id,o,'aa100000-0000-4000-8000-000000000001',name,10,case when name='Rice' then ci end,null
    from (values
      ('aa400000-0000-4000-8000-000000000001'::uuid,'Rice'),
      ('aa400000-0000-4000-8000-000000000002'::uuid,'Beans'),
      ('aa400000-0000-4000-8000-000000000003'::uuid,'Soap')) x(id,name);
  insert into inventory_items(id,organization_id,room_id,display_name,quantity_on_hand,removed_at) values
    ('aa400000-0000-4000-8000-000000000004',o,'aa100000-0000-4000-8000-000000000002','Office',7,null),
    ('aa400000-0000-4000-8000-000000000005',o,'aa100000-0000-4000-8000-000000000001','Removed',8,now()),
    ('aa400000-0000-4000-8000-000000000006',ob,'aa100000-0000-4000-8000-000000000003','Other',9,null);
  staff:=gen_random_uuid();
  insert into auth.users(id,email,raw_app_meta_data,raw_user_meta_data)
    values(staff,'stock-v2-staff@example.test','{}','{}');
  insert into users(id,organization_id,email,name,role) values(staff,o,'stock-v2-staff@example.test','Staff','staff');
  perform set_config('test.v2.staff',staff::text,true);
  perform set_config('test.v2.lines','[
    {"inventory_item_id":"aa400000-0000-4000-8000-000000000001","counted_quantity":4},
    {"inventory_item_id":"aa400000-0000-4000-8000-000000000002","keep_recorded":true},
    {"inventory_item_id":"aa400000-0000-4000-8000-000000000003","counted_quantity":3}]',true);
end $$;

select has_column('public','cameras','paused_at','pause has a timestamp');
select has_column('public','cameras','pause_confirmed_at','pause has separate confirmation');
select has_function('public','camera_stock_count_preflight',array['uuid'],'preflight exists');
select has_function('public','start_camera_stock_count',array['uuid','boolean'],'atomic start exists');

-- Readings include hidden, pending, legacy and already approved rows.
insert into inference_results(id,organization_id,camera_id,source_room_id,status,captured_at,pending_deltas,summary)
  select id,current_setting('test.v2.org')::uuid,'aa300000-0000-4000-8000-000000000001',
    'aa100000-0000-4000-8000-000000000001',status,now(),'[]',summary
  from (values
    ('aa500000-0000-4000-8000-000000000001'::uuid,'needs_review','{"review_reason":"hidden_setup_reason"}'::jsonb),
    ('aa500000-0000-4000-8000-000000000002'::uuid,'pending','{}'::jsonb)) x(id,status,summary);
insert into camera_events(id,organization_id,camera_id,status,triggered_at) values
  ('aa600000-0000-4000-8000-000000000001',current_setting('test.v2.org')::uuid,'aa300000-0000-4000-8000-000000000001','needs_review',now()),
  ('aa600000-0000-4000-8000-000000000002',current_setting('test.v2.org')::uuid,'aa300000-0000-4000-8000-000000000001','auto_approved',now());
insert into inference_results(id,organization_id,camera_id,source_room_id,status,captured_at,monitoring_config_revision)
 values('aa500000-0000-4000-8000-000000000009',current_setting('test.v2.org')::uuid,
   'aa300000-0000-4000-8000-000000000001','aa100000-0000-4000-8000-000000000001','approved',now(),
   camera_monitoring_config_revision('aa100000-0000-4000-8000-000000000001','{"x":0,"y":0,"width":0.5,"height":0.5}'));
insert into org_settings(organization_id,key,value) values
 (current_setting('test.v2.org')::uuid,'vision.auto_apply_enabled','true'),
 (current_setting('test.v2.org')::uuid,'vision.semantic_accepted_policy',jsonb_build_object(
   'camera_id','aa300000-0000-4000-8000-000000000001','config_revision',
   camera_monitoring_config_revision('aa100000-0000-4000-8000-000000000001','{"x":0,"y":0,"width":0.5,"height":0.5}')))
 on conflict(organization_id,key) do update set value=excluded.value;
select test_set_auth_uid(current_setting('test.v2.owner')::uuid);
select set_config('test.v2.preflight',camera_stock_count_preflight('aa300000-0000-4000-8000-000000000001')::text,true);
select is(current_setting('test.v2.preflight')::jsonb#>>'{room,name}','Pantry','preflight returns room');
select is((current_setting('test.v2.preflight')::jsonb->>'waiting_total')::int,3,'preflight includes all waiting sources, including hidden rows');
select is((current_setting('test.v2.preflight')::jsonb->>'item_count')::int,3,'preflight counts live items only');
select is((current_setting('test.v2.preflight')::jsonb->>'item_limit')::int,500,'preflight publishes item limit');
select ok((current_setting('test.v2.preflight')::jsonb->>'area_drawn')::boolean,'preflight includes watched area');
select ok((current_setting('test.v2.preflight')::jsonb->>'helper_linked')::boolean,'preflight recognizes linked Helper');
select ok((current_setting('test.v2.preflight')::jsonb->>'auto_apply_policy_bound')::boolean,'preflight exposes a currently bound counted policy');
select is(jsonb_array_length(current_setting('test.v2.preflight')::jsonb->'room_cameras'),2,'preflight excludes browser cameras');
select is((select status::text from cameras where id='aa300000-0000-4000-8000-000000000001'),'active','preflight changes nothing');
select throws_ok($$select start_camera_stock_count('aa300000-0000-4000-8000-000000000001',false)$$,
  'P0001','conflict: review pending movements first','start without discard refuses waiting readings');
select is((select status::text from cameras where id='aa300000-0000-4000-8000-000000000001'),'active','refusal never leaves a paused camera');

select set_config('test.v2.start',start_camera_stock_count('aa300000-0000-4000-8000-000000000001',true)::text,true);
select set_config('test.v2.ticket',current_setting('test.v2.start')::jsonb->>'ticket_id',true);
select is((current_setting('test.v2.start')::jsonb->>'closed_readings')::int,3,'start closes every waiting source');
select is((select count(*)::int from inference_results where id in ('aa500000-0000-4000-8000-000000000001','aa500000-0000-4000-8000-000000000002') and status='rejected' and pending_deltas is null and summary->>'review_resolution'='replaced_by_starting_stock'),2,'hidden and pending readings have a durable resolution');
select is((select status from inference_results where id='aa500000-0000-4000-8000-000000000009'),'approved','start leaves approved inference intact');
select is((select status::text from camera_events where id='aa600000-0000-4000-8000-000000000002'),'auto_approved','approved legacy row stays intact');
select is((select count(*)::int from cameras where organization_id=current_setting('test.v2.org')::uuid and status='paused' and paused_at is not null and pause_confirmed_at is null),2,'all active network cameras pause with a fresh boundary');
select is((select status::text from cameras where id='aa300000-0000-4000-8000-000000000003'),'active','browser camera is not paused');
select ok(abs(extract(epoch from ((current_setting('test.v2.start')::jsonb->>'expires_at')::timestamptz-now()))-1800)<1,'ticket lasts thirty minutes');
select is((select item->>'canonical_unit' from jsonb_array_elements(current_setting('test.v2.start')::jsonb->'items') item where item->>'display_name'='Rice'),'bag','items expose canonical unit fallback');
select is(jsonb_array_length(current_setting('test.v2.start')::jsonb->'paused_camera_ids'),2,'ticket records both cameras to resume');
select is(jsonb_array_length(start_camera_stock_count('aa300000-0000-4000-8000-000000000001',false)->'paused_camera_ids'),2,'second start carries the caller pause list');

select throws_ok($$select commit_camera_stock_review(current_setting('test.v2.ticket')::uuid,current_setting('test.v2.lines')::jsonb,false)$$,
  'P0001','conflict: camera has not confirmed the pause','live Helper must confirm pause');
select throws_ok($$select commit_camera_stock_review(current_setting('test.v2.ticket')::uuid,current_setting('test.v2.lines')::jsonb,true)$$,
  'P0001','conflict: camera has not confirmed the pause','save anyway cannot bypass the three minute wait');
select throws_ok($$select commit_camera_stock_review(current_setting('test.v2.ticket')::uuid,current_setting('test.v2.lines')::jsonb)$$,
  'P0001','conflict: camera has not confirmed the pause','old wrapper enforces the same barrier');

reset role;
update cameras set pause_confirmed_at=now() where organization_id=current_setting('test.v2.org')::uuid;
select test_set_auth_uid(current_setting('test.v2.owner')::uuid);
-- Invalid line cases must leave the ticket usable.
select throws_ok(format('select commit_camera_stock_review(%L::uuid,%L::jsonb,false)',current_setting('test.v2.ticket'),bad),
 'P0001','invalid: confirm every current item once','non-array count lines refused')
 from unnest(array['null','{}','"text"']) bad;
select throws_ok(format('select commit_camera_stock_review(%L::uuid,%L::jsonb,false)',current_setting('test.v2.ticket'),
 jsonb_set(current_setting('test.v2.lines')::jsonb,'{1}',bad::jsonb)),
 'P0001','invalid: count line','line structure refused: '||bad) from unnest(array[
 'null','[]','{"inventory_item_id":"aa400000-0000-4000-8000-000000000002"}',
 '{"inventory_item_id":2,"counted_quantity":1}',
 '{"inventory_item_id":"aa400000-0000-4000-8000-000000000002","counted_quantity":"1"}',
 '{"inventory_item_id":"aa400000-0000-4000-8000-000000000002","keep_recorded":false}',
 '{"inventory_item_id":"aa400000-0000-4000-8000-000000000002","keep_recorded":null}',
 '{"inventory_item_id":"aa400000-0000-4000-8000-000000000002","keep_recorded":true,"unexpected":true}'
 ]) bad;
select throws_ok(format('select commit_camera_stock_review(%L::uuid,%L::jsonb,false)',current_setting('test.v2.ticket'),
  (select jsonb_agg(jsonb_build_object('inventory_item_id',v->>'inventory_item_id','keep_recorded',true)) from jsonb_array_elements(current_setting('test.v2.lines')::jsonb) v)),
  'P0001','invalid: count at least one item','all-kept is not a count');
select throws_ok(format('select commit_camera_stock_review(%L::uuid,%L::jsonb,false)',current_setting('test.v2.ticket'),
  jsonb_set(current_setting('test.v2.lines')::jsonb,'{0,keep_recorded}','true')),
  'P0001','invalid: count line','cannot count and keep the same row');
select throws_ok(format('select commit_camera_stock_review(%L::uuid,%L::jsonb,false)',current_setting('test.v2.ticket'),
  jsonb_set(current_setting('test.v2.lines')::jsonb,'{0,inventory_item_id}','"not-a-uuid"')),
  'P0001','invalid: count line','bad UUID is a semantic refusal');
select throws_ok(format('select commit_camera_stock_review(%L::uuid,%L::jsonb,false)',current_setting('test.v2.ticket'),
  (select jsonb_agg(current_setting('test.v2.lines')::jsonb->0) from generate_series(1,501))),
  'P0001','invalid: confirm every current item once','501 lines are refused');
select throws_ok(format('select commit_camera_stock_review(%L::uuid,%L::jsonb,false)',current_setting('test.v2.ticket'),
  jsonb_set(current_setting('test.v2.lines')::jsonb,'{1,inventory_item_id}',to_jsonb(id))),
  'P0001','invalid: confirm every current item once','kept row must be live and belong to this room: '||id)
  from unnest(array['aa400000-0000-4000-8000-000000000004','aa400000-0000-4000-8000-000000000005','aa400000-0000-4000-8000-000000000006','aa400000-0000-4000-8000-000000000099']) id;
select throws_ok(format('select commit_camera_stock_review(%L::uuid,%L::jsonb,false)',current_setting('test.v2.ticket'),
  jsonb_set(current_setting('test.v2.lines')::jsonb,'{1,inventory_item_id}',current_setting('test.v2.lines')::jsonb#>'{0,inventory_item_id}')),
  'P0001','invalid: confirm every current item once','duplicate count and keep do not pass exact set equality');

reset role;
insert into inference_results(id,organization_id,camera_id,source_room_id,status,captured_at,created_at,pending_deltas)
  select id,current_setting('test.v2.org')::uuid,'aa300000-0000-4000-8000-000000000001',
    'aa100000-0000-4000-8000-000000000001','pending',now(),created_at,'[]'
  from (values ('aa500000-0000-4000-8000-000000000003'::uuid,now()+interval '1 second'),
    ('aa500000-0000-4000-8000-000000000004'::uuid,now()-interval '1 minute')) x(id,created_at);
select set_config('test.v2.epoch',(select capture_epoch::text from camera_stock_state where room_id='aa100000-0000-4000-8000-000000000001'),true);
select test_set_auth_uid(current_setting('test.v2.owner')::uuid);
select set_config('test.v2.receipt',commit_camera_stock_review(current_setting('test.v2.ticket')::uuid,current_setting('test.v2.lines')::jsonb,false)::text,true);
select is((current_setting('test.v2.receipt')::jsonb->>'closed_readings')::int,2,'commit closes both new and old-created-at in-flight inserts');
select is((select status from inference_results where id='aa500000-0000-4000-8000-000000000009'),'approved','commit leaves approved inference intact');
select is((current_setting('test.v2.receipt')::jsonb->>'kept_count')::int,1,'receipt identifies kept count');
select is((select quantity_on_hand from inventory_items where id='aa400000-0000-4000-8000-000000000002'),10,'kept quantity stays unchanged');
select is((select quantity_on_hand from inventory_items where id='aa400000-0000-4000-8000-000000000001'),4,'counted quantity uses scan seam');
select ok((commit_camera_stock_review(current_setting('test.v2.ticket')::uuid,'[]',false)->>'replayed')::boolean,'ticket retries return stored receipt');
select ok(camera_stock_count_preflight('aa300000-0000-4000-8000-000000000001')->>'last_confirmed_at' is not null,'preflight exposes last completed count through RPC');
reset role;
select isnt((select capture_epoch::text from camera_stock_state where room_id='aa100000-0000-4000-8000-000000000001'),current_setting('test.v2.epoch'),'commit rotates capture epoch');

-- Each failed setup must roll back without pausing the camera.
update cameras set status='active' where id='aa300000-0000-4000-8000-000000000001';
savepoint valid_setup;
delete from zones where camera_id='aa300000-0000-4000-8000-000000000001';
select test_set_auth_uid(current_setting('test.v2.owner')::uuid);
select throws_ok($$select start_camera_stock_count('aa300000-0000-4000-8000-000000000001',true)$$,
  'P0001','conflict: choose the watched area first','missing area refuses atomically');
select is((select status::text from cameras where id='aa300000-0000-4000-8000-000000000001'),'active','missing area leaves active');
rollback to valid_setup;
update inventory_items set removed_at=now() where room_id='aa100000-0000-4000-8000-000000000001';
select test_set_auth_uid(current_setting('test.v2.owner')::uuid);
select throws_ok($$select start_camera_stock_count('aa300000-0000-4000-8000-000000000001',true)$$,
  'P0001','conflict: add the products kept in this room first','empty room refuses');
select is((select status::text from cameras where id='aa300000-0000-4000-8000-000000000001'),'active','empty room leaves active');
rollback to valid_setup;
insert into inventory_items(organization_id,room_id,display_name,quantity_on_hand)
 select current_setting('test.v2.org')::uuid,'aa100000-0000-4000-8000-000000000001','Extra '||i,1 from generate_series(1,498) i;
select test_set_auth_uid(current_setting('test.v2.owner')::uuid);
select throws_ok($$select start_camera_stock_count('aa300000-0000-4000-8000-000000000001',true)$$,
  'P0001','conflict: this room has more than 500 products','501-item room refuses');
select is((select status::text from cameras where id='aa300000-0000-4000-8000-000000000001'),'active','oversize room leaves active');
rollback to valid_setup;
update cameras set agent_ref=null where id='aa300000-0000-4000-8000-000000000001';
select test_set_auth_uid(current_setting('test.v2.owner')::uuid);
select throws_ok($$select start_camera_stock_count('aa300000-0000-4000-8000-000000000001',true)$$,
  'P0001','conflict: camera is not linked to a camera computer','unlinked camera refuses');
select is((select status::text from cameras where id='aa300000-0000-4000-8000-000000000001'),'active','unlinked camera leaves active');
rollback to valid_setup;
-- Construct a legacy reserved assignment that today's rename guard prevents.
alter table public.rooms disable trigger guard_reserved_camera_room;
update rooms set name='Unassigned' where id='aa100000-0000-4000-8000-000000000001';
select test_set_auth_uid(current_setting('test.v2.owner')::uuid);
select throws_ok($$select start_camera_stock_count('aa300000-0000-4000-8000-000000000001',true)$$,
  'P0001','conflict: put this camera in a room first','reserved room refuses');
select is((select status::text from cameras where id='aa300000-0000-4000-8000-000000000001'),'active','reserved room leaves active');
rollback to valid_setup;
release savepoint valid_setup;

-- Staff still have both capabilities but cannot pause through security definer RPCs.
select test_set_auth_uid(current_setting('test.v2.staff')::uuid);
select ok(role_has_capability(auth.uid(),'inventory.adjust') and role_has_capability(auth.uid(),'vision.accept'),'staff fixture has count capabilities');
select throws_ok($$select camera_stock_count_preflight('aa300000-0000-4000-8000-000000000001')$$,'P0001','forbidden: capability','staff preflight forbidden');
select throws_ok($$select start_camera_stock_count('aa300000-0000-4000-8000-000000000001',false)$$,'P0001','forbidden: capability','staff start forbidden');
select throws_ok($$select commit_camera_stock_review(current_setting('test.v2.ticket')::uuid,'[]')$$,'P0001','forbidden: capability','staff old commit forbidden even on replay');
select throws_ok($$select commit_camera_stock_review(current_setting('test.v2.ticket')::uuid,'[]',false)$$,'P0001','forbidden: capability','staff new commit forbidden even on replay');
select is((select status::text from cameras where id='aa300000-0000-4000-8000-000000000001'),'active','staff refusal leaves camera active');
reset role;
select test_set_auth_uid(current_setting('test.v2.other_owner')::uuid);
select throws_ok($$select camera_stock_count_preflight('aa300000-0000-4000-8000-000000000001')$$,'P0001','not found: camera','cross-tenant preflight refused');
select throws_ok($$select start_camera_stock_count('aa300000-0000-4000-8000-000000000001',true)$$,'P0001','not found: camera','cross-tenant start refused');
select throws_ok($$select commit_camera_stock_review(current_setting('test.v2.ticket')::uuid,'[]',false)$$,'P0001','not found: stock review','cross-tenant commit refused even on replay');
select test_set_auth_uid(gen_random_uuid());
select throws_ok($$select camera_stock_count_preflight('aa300000-0000-4000-8000-000000000001')$$,'P0001','forbidden: capability','no-org caller refused');
reset role;

-- Pause reset is transition-only; a live silent helper gets a bounded escape.
update cameras set pause_confirmed_at=now(),paused_at=now()-interval '1 day' where id='aa300000-0000-4000-8000-000000000001';
update cameras set status='paused' where id='aa300000-0000-4000-8000-000000000001';
select ok((select pause_confirmed_at is null and paused_at=now() from cameras where id='aa300000-0000-4000-8000-000000000001'),'new pause clears confirmation and stamps boundary');
update cameras set label='Renamed' where id='aa300000-0000-4000-8000-000000000001';
select ok((select pause_confirmed_at is null and paused_at=now() from cameras where id='aa300000-0000-4000-8000-000000000001'),'other writes preserve boundary');
update cameras set pause_confirmed_at=null,paused_at=clock_timestamp()-interval '4 minutes' where connection_type='rtsp' and organization_id=current_setting('test.v2.org')::uuid;
select test_set_auth_uid(current_setting('test.v2.owner')::uuid);
select set_config('test.v2.ticket',start_camera_stock_count('aa300000-0000-4000-8000-000000000001',false)->>'ticket_id',true);
select ok((commit_camera_stock_review(current_setting('test.v2.ticket')::uuid,current_setting('test.v2.lines')::jsonb,true)->>'pause_unconfirmed')::boolean,'save anyway after three minutes is marked unconfirmed');
reset role;
update agents set last_heartbeat_at=now()-interval '10 minutes' where id='aa200000-0000-4000-8000-000000000001';
select test_set_auth_uid(current_setting('test.v2.owner')::uuid);
select set_config('test.v2.ticket',start_camera_stock_count('aa300000-0000-4000-8000-000000000001',false)->>'ticket_id',true);
select is((commit_camera_stock_review(current_setting('test.v2.ticket')::uuid,
  (select jsonb_agg(jsonb_build_object('inventory_item_id',v->>'inventory_item_id','counted_quantity',2)) from jsonb_array_elements(current_setting('test.v2.lines')::jsonb) v))->>'pause_unconfirmed')::boolean,false,'old all-counted wrapper succeeds with offline Helper');

reset role;
-- Positive upper boundary: 500 live items, counted through the existing seam.
savepoint limit_fixture;
insert into inventory_items(organization_id,room_id,display_name,quantity_on_hand)
 select current_setting('test.v2.org')::uuid,'aa100000-0000-4000-8000-000000000001','Limit '||i,1 from generate_series(1,497) i;
select test_set_auth_uid(current_setting('test.v2.owner')::uuid);
select set_config('test.v2.ticket',start_camera_stock_count('aa300000-0000-4000-8000-000000000001',false)->>'ticket_id',true);
select lives_ok(format('select commit_camera_stock_review(%L::uuid,%L::jsonb,false)',current_setting('test.v2.ticket'),
 (select jsonb_agg(jsonb_build_object('inventory_item_id',id,'counted_quantity',quantity_on_hand)) from inventory_items
  where room_id='aa100000-0000-4000-8000-000000000001' and removed_at is null)),
 'exactly 500 counted items save successfully');
rollback to limit_fixture;
release savepoint limit_fixture;
select function_privs_are('public','camera_stock_count_preflight',array['uuid'],'anon',array[]::name[],'anon cannot preflight');
select function_privs_are('public','start_camera_stock_count',array['uuid','boolean'],'anon',array[]::name[],'anon cannot start');
select function_privs_are('public','commit_camera_stock_review',array['uuid','jsonb','boolean'],'anon',array[]::name[],'anon cannot commit');
select function_privs_are('camera_attribution','lock_stock_count_readings',array['uuid','uuid'],'authenticated',array[]::name[],'reader locking helper stays private');
select function_privs_are('camera_attribution','close_stock_count_readings',array['uuid','uuid'],'service_role',array[]::name[],'closing helper cannot be called directly by service role');
select function_privs_are('camera_attribution','close_stock_count_readings',array['uuid','uuid'],'authenticated',array[]::name[],'authenticated cannot directly close readings');
select function_privs_are('camera_attribution','lock_stock_count_readings',array['uuid','uuid'],'service_role',array[]::name[],'service cannot directly lock readings');
select * from finish();
rollback;
