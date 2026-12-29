\i supabase/tests/setup.sql
begin;
select no_plan();

-- 20261018190000: three review rules that could lose a correct camera reading.
-- Each scenario uses its own room item so one item's ledger never decides another's.
do $$
declare o uuid; u uuid; other_o uuid; other_u uuid; a uuid; c uuid; r uuid; r_office uuid; l uuid; box jsonb;
  v_name text;
begin
  perform set_config('request.jwt.claim.role','service_role',true);
  select org_id,user_id into o,u from test_make_camera_org('camera_review_dead_ends');
  select org_id,user_id into other_o,other_u from test_make_camera_org('camera_review_dead_ends_other');
  insert into locations(organization_id,name) values(o,'Building') returning id into l;
  insert into rooms(organization_id,location_id,name) values(o,l,'Pantry') returning id into r;
  insert into rooms(organization_id,location_id,name) values(o,l,'Office') returning id into r_office;
  insert into agents(organization_id,name,token_hash,status)
    values(o,'Desktop','review-dead-ends-token','online') returning id into a;
  insert into cameras(organization_id,label,connection_type,status,agent_ref,room_id,needs_credentials,
    frame_egress_acknowledged_at,frame_egress_acknowledged_by)
    values(o,'Pantry','rtsp','active',a,r,false,now(),u) returning id into c;
  box := '{"x":0.1,"y":0.1,"width":0.7,"height":0.8}';
  insert into zones(organization_id,camera_id,label,bounding_box) values(o,c,'Inventory area',box);
  -- One product per scenario, each with its own canonical item (a shared one
  -- would make every row a duplicate_active_row).
  foreach v_name in array array['Shelf','Parked','Delivery','Transfer','Count','Earlier'] loop
    with ci as (insert into canonical_items(canonical_name,vertical,category,unit_of_measure)
      values('Acme '||v_name,'other','supplies','each') returning id)
    insert into inventory_items(organization_id,room_id,canonical_item_id,display_name,brand,unit,quantity_on_hand,created_at)
      select o,r,ci.id,'Acme '||v_name,'Acme','each',10,now()-interval '1 day' from ci;
  end loop;
  insert into org_settings(organization_id,key,value) values
    (o,'vision.auto_apply_enabled','false'),
    (o,'vision.semantic_accepted_policy',jsonb_build_object('model_id','sha256:'||repeat('a',64),
      'policy_id','sha256:'||repeat('b',64),'evaluation_receipt_sha256',repeat('c',64),
      'camera_id',c,'room_id',r,'config_revision',public.camera_monitoring_config_revision(r,box)))
    on conflict(organization_id,key) do update set value=excluded.value;
  perform set_config('test.dead.org',o::text,true);
  perform set_config('test.dead.owner',u::text,true);
  perform set_config('test.dead.other_owner',other_u::text,true);
  perform set_config('test.dead.agent',a::text,true);
  perform set_config('test.dead.camera',c::text,true);
  perform set_config('test.dead.room',r::text,true);
  perform set_config('test.dead.office',r_office::text,true);
end $$;

create function pg_temp.item(p_name text) returns uuid language sql as $$
  select id from inventory_items where display_name='Acme '||p_name
    and organization_id=current_setting('test.dead.org')::uuid
$$;

-- A counted Gemini reading of one taken or added package, tied to its room item.
create function pg_temp.reading(p_item text,p_direction text,p_before integer,p_after integer,
  p_age interval) returns uuid language plpgsql as $$
declare r uuid := current_setting('test.dead.room')::uuid; c uuid := current_setting('test.dead.camera')::uuid;
  b jsonb; result_id uuid; s jsonb; catalog jsonb; t timestamptz := clock_timestamp()-p_age;
begin
  select bounding_box into b from zones where camera_id=c and label='Inventory area' limit 1;
  catalog := camera_attribution.room_product_catalog(current_setting('test.dead.org')::uuid,r);
  s := jsonb_build_object('contract','semantic-v1','event_type','product_change',
    'semantic',jsonb_build_object('product',jsonb_build_object('name',p_item,'brand','Acme','variant','',
      'size','','package_type','each'),'quantity',1,'quantity_basis','package_count','direction',p_direction,
      'model_id','sha256:'||repeat('a',64),'policy_id','sha256:'||repeat('b',64)),
    'catalog_selection',jsonb_build_object('contract','room-catalog-v1','snapshot_id',catalog->>'snapshot_id',
      'status','matched','inventory_item_id',pg_temp.item(p_item)),
    'observed_label',jsonb_build_object('visible_text','Acme '||p_item,'identity_readable',true),
    'quantity_evidence',jsonb_build_object('kind','individual','packages_moved',1,'units_per_package',1,
      'label_text','','before',p_before,'after',p_after));
  insert into inference_results(organization_id,camera_id,agent_ref,source_room_id,captured_at,created_at,
    agent_request_id,summary,deltas,status,monitoring_config_revision,source_monitoring_box)
    values(current_setting('test.dead.org')::uuid,c,current_setting('test.dead.agent')::uuid,r,t,t,
      gen_random_uuid()::text,s,jsonb_build_array(jsonb_build_object('class_name','Acme '||p_item,
        'quantity',case when p_direction='taken' then -1 else 1 end,'quantity_basis','package_count','unit_name','each')),
      'pending',public.camera_monitoring_config_revision(r,b),b) returning id into result_id;
  perform public.apply_inference_result(result_id);
  return result_id;
end $$;

create function pg_temp.approve(p_result uuid,p_item text,p_qty integer) returns text language sql as $$
  select format('select public.approve_inference_result_items(%L::uuid,%L::jsonb)',p_result,
    jsonb_build_array(jsonb_build_object('source_index',0,'inventory_item_id',pg_temp.item(p_item),'quantity',p_qty)))
$$;

create function pg_temp.on_hand(p_item text) returns integer language sql as $$
  select quantity_on_hand from inventory_items where id=pg_temp.item(p_item)
$$;

create temp table dead_cases(label text primary key,id uuid);
grant select on dead_cases to authenticated;
grant execute on function pg_temp.item(text),pg_temp.approve(uuid,text,integer),pg_temp.on_hand(text) to authenticated;

-- 1. The camera's before count is the watched shelf; the room holds 10.
insert into dead_cases values('shelf',pg_temp.reading('Shelf','taken',4,3,interval '0'));
select is((select status from inference_results where id=(select id from dead_cases where label='shelf')),'needs_review',
  'without an accepted policy the counted take waits for a person');
select test_set_auth_uid(current_setting('test.dead.owner')::uuid);
select lives_ok(pg_temp.approve((select id from dead_cases where label='shelf'),'Shelf',-1),
  'a person confirms a take when the camera''s shelf count differs from the room count');
select is(pg_temp.on_hand('Shelf'),9,'the confirmed take applies to the count as it stands');
reset role;

-- The automatic writer still requires the counts to agree, and the trigger stays its backstop.
select set_config('request.jwt.claim.role','service_role',true);
update org_settings set value='true' where organization_id=current_setting('test.dead.org')::uuid
  and key='vision.auto_apply_enabled';
insert into dead_cases values('parked',pg_temp.reading('Parked','taken',4,3,interval '0'));
select is((select summary->>'review_reason' from inference_results where id=(select id from dead_cases where label='parked')),
  'quantity_state_conflict','an automatic write whose before count differs from stock is parked');
select is(pg_temp.on_hand('Parked'),10,'the parked reading writes nothing');
create function pg_temp.force_automatic(p_result uuid,p_item text) returns void language plpgsql as $$
declare v_change uuid;
begin
  v_change := public.apply_inventory_change(current_setting('test.dead.org')::uuid,pg_temp.item(p_item),-1,
    'camera',null::uuid,'{"kind":"counted_camera_verified"}',null::uuid);
  update inventory_changes set inference_result_id=p_result where id=v_change;
  update inference_results set status='approved',pending_deltas='[]' where id=p_result;
end $$;
select throws_ok(format('select pg_temp.force_automatic(%L::uuid,%L)',(select id from dead_cases where label='parked'),'Parked'),
  'P0001','conflict: camera starting count differs from stock',
  'an approval nobody reviewed is still refused when the counts disagree');
update org_settings set value='false' where organization_id=current_setting('test.dead.org')::uuid
  and key='vision.auto_apply_enabled';
select test_set_auth_uid(current_setting('test.dead.owner')::uuid);
select lives_ok(pg_temp.approve((select id from dead_cases where label='parked'),'Parked',-1),
  'a person can answer a reading parked as quantity_state_conflict');
select is(pg_temp.on_hand('Parked'),9,'and the take is applied once');
reset role;

-- 2. Only a count supersedes a waiting reading.
select set_config('request.jwt.claim.role','service_role',true);
insert into dead_cases values('delivery',pg_temp.reading('Delivery','taken',10,9,interval '10 minutes'));
select public.apply_inventory_change(current_setting('test.dead.org')::uuid,pg_temp.item('Delivery'),12,
  'vendor_delivery',null::uuid,null::text,current_setting('test.dead.owner')::uuid);
select test_set_auth_uid(current_setting('test.dead.owner')::uuid);
select is((select count(*)::integer from public.camera_review_holds(array[(select id from dead_cases where label='delivery')])),0,
  'a delivery after the reading does not hold it');
select lives_ok(pg_temp.approve((select id from dead_cases where label='delivery'),'Delivery',-1),
  'a take seen before a delivery is still confirmable');
select is(pg_temp.on_hand('Delivery'),21,'both the delivery and the take count: 10 + 12 - 1');
reset role;

select set_config('request.jwt.claim.role','service_role',true);
insert into dead_cases values('transfer',pg_temp.reading('Transfer','taken',10,9,interval '10 minutes'));
select public.apply_inventory_change(current_setting('test.dead.org')::uuid,pg_temp.item('Transfer'),-3,
  'internal_transfer',null::uuid,null::text,current_setting('test.dead.owner')::uuid);
-- As if the automatic writer had parked it under the old rule.
update inference_results set summary=summary||'{"review_reason":"stock_changed_after_observation"}'
  where id=(select id from dead_cases where label='transfer');
select test_set_auth_uid(current_setting('test.dead.owner')::uuid);
select lives_ok(pg_temp.approve((select id from dead_cases where label='transfer'),'Transfer',-1),
  'a reading parked as superseded by a transfer can now be confirmed');
select is(pg_temp.on_hand('Transfer'),6,'the transfer and the take both count: 10 - 3 - 1');
reset role;

select set_config('request.jwt.claim.role','service_role',true);
insert into dead_cases values('count',pg_temp.reading('Count','taken',10,9,interval '10 minutes'));
select public.apply_inventory_change(current_setting('test.dead.org')::uuid,pg_temp.item('Count'),-2,
  'manual',null::uuid,null::text,current_setting('test.dead.owner')::uuid);
select test_set_auth_uid(current_setting('test.dead.owner')::uuid);
select results_eq(format('select hold,blocking_result_id from public.camera_review_holds(array[%L::uuid])',
    (select id from dead_cases where label='count')),
  $$values ('superseded'::text,null::uuid)$$,
  'a typed count after the reading supersedes it, and the queue can say so before the tap');
select throws_ok(pg_temp.approve((select id from dead_cases where label='count'),'Count',-1),
  'P0001','conflict: stock changed after camera observation','a superseded reading is still refused at approval');
select is(pg_temp.on_hand('Count'),8,'the typed count stands');
reset role;

-- An earlier reading of the same item is answered first, and the queue names it.
select set_config('request.jwt.claim.role','service_role',true);
insert into dead_cases values('earlier',pg_temp.reading('Earlier','taken',10,9,interval '20 minutes'));
insert into dead_cases values('later',pg_temp.reading('Earlier','added',9,10,interval '10 minutes'));
select test_set_auth_uid(current_setting('test.dead.owner')::uuid);
select results_eq(format('select hold,blocking_result_id from public.camera_review_holds(array[%L::uuid,%L::uuid])',
    (select id from dead_cases where label='later'),(select id from dead_cases where label='earlier')),
  format('values (%L::text,%L::uuid)','earlier_waiting',(select id from dead_cases where label='earlier')),
  'the later reading is held by the earlier one, which is named; the earlier one is free');
select throws_ok(pg_temp.approve((select id from dead_cases where label='later'),'Earlier',1),
  'P0001','conflict: earlier camera movement needs review','the later reading cannot jump the queue');
select lives_ok(pg_temp.approve((select id from dead_cases where label='earlier'),'Earlier',-1),
  'the earlier reading is answered first');
select is((select count(*)::integer from public.camera_review_holds(array[(select id from dead_cases where label='later')])),0,
  'answering the earlier reading releases the later one');
select lives_ok(pg_temp.approve((select id from dead_cases where label='later'),'Earlier',1),
  'the later reading is then confirmable');
select is(pg_temp.on_hand('Earlier'),10,'reviewing in observation order keeps the count');
reset role;

-- The holds read stays inside the caller's organization and is not anonymous.
select set_config('request.jwt.claim.role','service_role',true);
insert into dead_cases values('held',pg_temp.reading('Count','taken',8,7,interval '30 minutes'));
select test_set_auth_uid(current_setting('test.dead.other_owner')::uuid);
select is((select count(*)::integer from public.camera_review_holds(array[(select id from dead_cases where label='held')])),0,
  'another organization learns nothing about these readings');
reset role;
select set_config('request.jwt.claim.role','service_role',true);
select ok(not has_function_privilege('anon','public.camera_review_holds(uuid[])','execute')
  and has_function_privilege('authenticated','public.camera_review_holds(uuid[])','execute')
  and not has_function_privilege('authenticated','camera_attribution.stock_order_hold(uuid,uuid)','execute'),
  'only signed-in members read holds; the rule itself is private');
select test_set_auth_uid(current_setting('test.dead.owner')::uuid);
select throws_ok(format('select * from public.camera_review_holds(%L::uuid[])',
    (select array_agg(gen_random_uuid()) from generate_series(1,51))),
  'P0001','invalid: ask about at most 50 readings at once','the read is bounded');
reset role;

-- 3. One network camera per room until cross-camera identity exists (PM-554).
select set_config('request.jwt.claim.role','service_role',true);
insert into cameras(id,organization_id,label,connection_type,status,agent_ref,needs_credentials,
  frame_egress_acknowledged_at,frame_egress_acknowledged_by)
  select id,current_setting('test.dead.org')::uuid,'Spare','rtsp','paused',current_setting('test.dead.agent')::uuid,false,
    now(),current_setting('test.dead.owner')::uuid
  from unnest(array['d6300000-0000-4000-8000-000000000001'::uuid,'d6300000-0000-4000-8000-000000000002']) id;
-- A retired browser camera keeps its room but watches nothing.
insert into cameras(organization_id,label,connection_type,status,room_id)
  values(current_setting('test.dead.org')::uuid,'Old webcam','webcam','paused',current_setting('test.dead.office')::uuid);
select set_config('request.jwt.claim.role','authenticated',true);
select test_set_auth_uid(current_setting('test.dead.owner')::uuid);
select lives_ok(format('select public.set_room_camera(%L::uuid,%L::uuid)',current_setting('test.dead.office'),
    'd6300000-0000-4000-8000-000000000001'),
  'a retired browser camera does not occupy the room');
select throws_ok(format('select public.set_room_camera(%L::uuid,%L::uuid)',current_setting('test.dead.office'),
    'd6300000-0000-4000-8000-000000000002'),
  'P0001','conflict: Office already has a camera. Replace it or choose another room.',
  'a second network camera is refused');
select is((select status::text from cameras where id='d6300000-0000-4000-8000-000000000001'),'paused',
  'the occupying camera is paused');
select throws_ok(format('select public.activate_camera_for_room(%L::uuid,%L::uuid,%L,true)',
    'd6300000-0000-4000-8000-000000000002',current_setting('test.dead.office'),'Office'),
  'P0001','conflict: Office already has a camera. Replace it or choose another room.',
  'setup is refused the same way, even beside a paused camera');
select lives_ok(format('select public.activate_camera_for_room(%L::uuid,%L::uuid,%L,true)',
    'd6300000-0000-4000-8000-000000000001',current_setting('test.dead.office'),'Office'),
  'the camera already in the room can be activated again');
select lives_ok(format('select public.replace_camera_for_room(%L::uuid,%L::uuid,%L,true,%L::uuid)',
    'd6300000-0000-4000-8000-000000000002',current_setting('test.dead.office'),'Office',
    'd6300000-0000-4000-8000-000000000001'),
  'replacing the room''s camera still works');
select is((select array_agg(id::text order by id) from cameras where room_id=current_setting('test.dead.office')::uuid
    and connection_type<>'webcam'),array['d6300000-0000-4000-8000-000000000002'],
  'after a replacement the room holds one network camera');
reset role;

select * from finish();
rollback;
