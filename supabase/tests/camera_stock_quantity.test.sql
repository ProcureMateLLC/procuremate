\i supabase/tests/setup.sql
begin;
select no_plan();

do $$
declare o uuid; u uuid; a uuid; c uuid; r uuid; l uuid; ci uuid; i uuid; box jsonb;
begin
  perform set_config('request.jwt.claim.role','service_role',true);
  select org_id,user_id into o,u from test_make_camera_org('camera_stock_quantity');
  insert into locations(organization_id,name) values(o,'Building') returning id into l;
  insert into rooms(organization_id,location_id,name) values(o,l,'Pantry') returning id into r;
  insert into agents(organization_id,name,token_hash,status)
    values(o,'Desktop','stock-quantity-test-token','online') returning id into a;
  insert into cameras(organization_id,label,connection_type,status,agent_ref,room_id,needs_credentials,
    frame_egress_acknowledged_at,frame_egress_acknowledged_by)
    values(o,'Pantry','rtsp','active',a,r,false,now(),u) returning id into c;
  box := '{"x":0.1,"y":0.1,"width":0.7,"height":0.8}';
  insert into zones(organization_id,camera_id,label,bounding_box) values(o,c,'Inventory area',box);
  insert into canonical_items(canonical_name,vertical,category,unit_of_measure)
    values('Acme Water','other','supplies','bottle') returning id into ci;
  insert into inventory_items(organization_id,room_id,canonical_item_id,display_name,brand,unit,quantity_on_hand,created_at)
    values(o,r,ci,'Acme Water','Acme','each',1,now()-interval '1 day') returning id into i;
  insert into org_settings(organization_id,key,value) values
    (o,'vision.auto_apply_enabled','true'),
    (o,'vision.semantic_accepted_policy',jsonb_build_object('model_id','sha256:'||repeat('a',64),
      'policy_id','sha256:'||repeat('b',64),'evaluation_receipt_sha256',repeat('c',64),
      'camera_id',c,'room_id',r,'config_revision',public.camera_monitoring_config_revision(r,box)))
    on conflict(organization_id,key) do update set value=excluded.value;
  perform set_config('test.quantity.item',i::text,true);
  perform set_config('test.quantity.org',o::text,true);
  perform set_config('test.quantity.owner',u::text,true);
  perform set_config('test.quantity.agent',a::text,true);
  perform set_config('test.quantity.camera',c::text,true);
  perform set_config('test.quantity.room',r::text,true);
end $$;

create function pg_temp.stock_result(p_direction text,p_qty integer,p_before integer,p_after integer,
  p_counted boolean default true,p_packages integer default 1,p_per integer default 1,
  p_time timestamptz default clock_timestamp()) returns uuid language plpgsql as $$
declare r uuid := current_setting('test.quantity.room')::uuid; c uuid := current_setting('test.quantity.camera')::uuid;
  b jsonb; result_id uuid; s jsonb; catalog jsonb;
begin
  select bounding_box into b from zones where camera_id=c and label='Inventory area' limit 1;
  catalog := camera_attribution.room_product_catalog(current_setting('test.quantity.org')::uuid,r);
  s := jsonb_build_object('contract','semantic-v1','event_type','product_change',
    'semantic',jsonb_build_object('product',jsonb_build_object('name','Water','brand','Acme','variant','',
      'size','','package_type','bottle'),'quantity',p_qty,'quantity_basis','package_count','direction',p_direction,
      'model_id','sha256:'||repeat('a',64),'policy_id','sha256:'||repeat('b',64)),
    'catalog_selection',jsonb_build_object('contract','room-catalog-v1','snapshot_id',catalog->>'snapshot_id',
      'status','matched','inventory_item_id',current_setting('test.quantity.item')),
    'observed_label',jsonb_build_object('visible_text','Acme Water 6 BOTTLES','identity_readable',true));
  if p_counted then
    s := s || jsonb_build_object('quantity_evidence',jsonb_build_object(
      'kind',case when p_per=1 then 'individual' else 'beverage_pack' end,
      'packages_moved',p_packages,'units_per_package',p_per,
      'label_text',case when p_per=1 then '' else '6 BOTTLES' end,'before',p_before,'after',p_after));
  end if;
  insert into inference_results(organization_id,camera_id,agent_ref,source_room_id,captured_at,created_at,
    agent_request_id,summary,deltas,status,monitoring_config_revision,source_monitoring_box)
    values(current_setting('test.quantity.org')::uuid,c,current_setting('test.quantity.agent')::uuid,r,p_time,p_time,
      gen_random_uuid()::text,s,jsonb_build_array(jsonb_build_object('class_name','Acme Water',
        'quantity',case when p_direction='taken' then -p_qty else p_qty end,'quantity_basis','package_count','unit_name','bottle')),
      'pending',public.camera_monitoring_config_revision(r,b),b) returning id into result_id;
  perform public.apply_inference_result(result_id);
  return result_id;
end $$;

create temp table quantity_cases(label text primary key,id uuid);
grant select on quantity_cases to authenticated;
insert into quantity_cases values('take',pg_temp.stock_result('taken',1,1,0));
select is((select quantity_on_hand from inventory_items where id=current_setting('test.quantity.item')::uuid),0,
  'an accepted clear take changes one each to zero even when the container is called a bottle');
select is((select status from inference_results where id=(select id from quantity_cases where label='take')),'approved',
  'the counted catalog reader reaches the automatic gate');
select public.apply_inference_result((select id from quantity_cases where label='take'));
select is((select count(*)::integer from inventory_changes where inference_result_id=(select id from quantity_cases where label='take')),1,
  'retrying the take writes one ledger entry');
insert into quantity_cases values('return',pg_temp.stock_result('added',1,0,1));
select is((select quantity_on_hand from inventory_items where id=current_setting('test.quantity.item')::uuid),1,
  'return restores zero to one');
insert into quantity_cases values('duplicate-return',pg_temp.stock_result('added',1,0,1));
select is((select status from inference_results where id=(select id from quantity_cases where label='duplicate-return')),'needs_review',
  'a second result claiming the same zero-to-one transition cannot add again');
select is((select count(*)::integer from inventory_changes where inference_result_id=(select id from quantity_cases where label='duplicate-return')),0,
  'the duplicate transition has no stock write');
update inference_results set status='rejected',pending_deltas=null where id=(select id from quantity_cases where label='duplicate-return');

-- The old reader still asks for review, and a later return cannot skip its take.
insert into quantity_cases values('pending-take',pg_temp.stock_result('taken',1,null,null,false));
insert into quantity_cases values('pending-return',pg_temp.stock_result('added',1,null,null,false));
select test_set_auth_uid(current_setting('test.quantity.owner')::uuid);
select throws_ok(format('select public.approve_inference_result_items(%L::uuid,%L::jsonb)',
  (select id from quantity_cases where label='pending-return'),
  jsonb_build_array(jsonb_build_object('source_index',0,'inventory_item_id',current_setting('test.quantity.item'),'quantity',1))),
  'P0001','conflict: earlier camera movement needs review','return cannot be approved ahead of the pending take');
reset role;
select is((select quantity_on_hand from inventory_items where id=current_setting('test.quantity.item')::uuid),1,
  'refused out-of-order review rolls back both count and ledger');
update inference_results set summary=summary||'{"review_reason":"earlier_movement_unresolved"}'
  where id=(select id from quantity_cases where label='pending-return');
select test_set_auth_uid(current_setting('test.quantity.owner')::uuid);
select lives_ok(format('select public.approve_inference_result_items(%L::uuid,%L::jsonb)',
  (select id from quantity_cases where label='pending-take'),
  jsonb_build_array(jsonb_build_object('source_index',0,'inventory_item_id',current_setting('test.quantity.item'),'quantity',-1))),
  'the earlier take remains confirmable');
select lives_ok(format('select public.approve_inference_result_items(%L::uuid,%L::jsonb)',
  (select id from quantity_cases where label='pending-return'),
  jsonb_build_array(jsonb_build_object('source_index',0,'inventory_item_id',current_setting('test.quantity.item'),'quantity',1))),
  'the return becomes confirmable once its earlier take is approved');
reset role;
select is((select quantity_on_hand from inventory_items where id=current_setting('test.quantity.item')::uuid),1,
  'reviewing in observation order preserves one item');

-- Start the next isolated scenario with zero bottles; no production rows are involved.
update inventory_items set quantity_on_hand=0,unit='bottle' where id=current_setting('test.quantity.item')::uuid;
select set_config('request.jwt.claim.role','service_role',true);
insert into quantity_cases values('pack',pg_temp.stock_result('added',6,0,6,true,1,6));
select is((select quantity_on_hand from inventory_items where id=current_setting('test.quantity.item')::uuid),6,
  'one labeled drink pack writes six bottles exactly once');
select is((select quantity_delta from inventory_changes where inference_result_id=(select id from quantity_cases where label='pack')),6,
  'the ledger is in drink units, not outer packs');
insert into quantity_cases values('bad-pack',pg_temp.stock_result('added',12,6,18,true,1,12));
select is((select count(*)::integer from inventory_changes where inference_result_id=(select id from quantity_cases where label='bad-pack')),0,
  'a six-bottle label cannot support twelve units');
update inference_results set status='rejected',pending_deltas=null where id=(select id from quantity_cases where label='bad-pack');
insert into quantity_cases values('unseen-shelf',pg_temp.stock_result('taken',1,null,null));
select is((select count(*)::integer from inventory_changes where inference_result_id=(select id from quantity_cases where label='unseen-shelf')),0,
  'an occluded before/after shelf never authorizes automatic stock');
select test_set_auth_uid(current_setting('test.quantity.owner')::uuid);
select lives_ok(format('select public.approve_inference_result_items(%L::uuid,%L::jsonb)',
  (select id from quantity_cases where label='unseen-shelf'),
  jsonb_build_array(jsonb_build_object('source_index',0,'inventory_item_id',current_setting('test.quantity.item'),'quantity',-1))),
  'a person can confirm a known movement when the whole shelf was not visible');
reset role;
update inventory_items set quantity_on_hand=6 where id=current_setting('test.quantity.item')::uuid;
select set_config('request.jwt.claim.role','service_role',true);

update org_settings set value='false' where organization_id=current_setting('test.quantity.org')::uuid and key='vision.auto_apply_enabled';
insert into quantity_cases values('disabled',pg_temp.stock_result('taken',1,6,5));
select is((select count(*)::integer from inventory_changes where inference_result_id=(select id from quantity_cases where label='disabled')),0,
  'the existing organization opt-out still wins');
update inference_results set status='rejected',pending_deltas=null where id=(select id from quantity_cases where label='disabled');
update org_settings set value='true' where organization_id=current_setting('test.quantity.org')::uuid and key='vision.auto_apply_enabled';
update org_settings set value=value||'{"camera_id":"00000000-0000-0000-0000-000000000000"}'
  where organization_id=current_setting('test.quantity.org')::uuid and key='vision.semantic_accepted_policy';
insert into quantity_cases values('other-camera-policy',pg_temp.stock_result('taken',1,6,5));
select is((select count(*)::integer from inventory_changes where inference_result_id=(select id from quantity_cases where label='other-camera-policy')),0,
  'a policy accepted for another camera cannot authorize this camera');
update inference_results set status='rejected',pending_deltas=null where id=(select id from quantity_cases where label='other-camera-policy');
insert into quantity_cases values('late-old-take',pg_temp.stock_result('taken',1,null,null,false,1,1,clock_timestamp()-interval '1 hour'));
select test_set_auth_uid(current_setting('test.quantity.owner')::uuid);
select throws_ok(format('select public.approve_inference_result_items(%L::uuid,%L::jsonb)',
  (select id from quantity_cases where label='late-old-take'),
  jsonb_build_array(jsonb_build_object('source_index',0,'inventory_item_id',current_setting('test.quantity.item'),'quantity',-1))),
  'P0001','conflict: stock changed after camera observation','a late old take cannot change a count already established by a newer observation');
reset role;

select ok(not has_function_privilege('authenticated','camera_attribution.valid_stock_quantity(jsonb)','execute')
  and not has_function_privilege('service_role','camera_attribution.stock_order_conflict(uuid,uuid)','execute'),
  'quantity and ordering helpers cannot be called directly by clients');

select * from finish();
rollback;
