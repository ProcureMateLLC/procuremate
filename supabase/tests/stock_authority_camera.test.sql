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
  select org_id,user_id into o,u from test_make_camera_org('stock_boundary');
  select org_id,user_id into other_o,other_u from test_make_camera_org('stock_boundary_other');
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


-- Only the final stock-writing boundary is under test. No model/runtime changes.
update public.inventory_items set quantity_on_hand=5 where id=pg_temp.item('Shelf');
select set_config('request.jwt.claim.role','authenticated',true);
select test_set_auth_uid(current_setting('test.dead.owner')::uuid);
create temp table authority_camera(connection_id uuid);
grant select on authority_camera to authenticated;
insert into authority_camera select public.source_connection_create_v1('{"provider":"clover","purpose":"pos","accountKey":"local-camera-boundary","consent":{"version":"source-rights-v1"},"ownAnalytics":true,"ownPersonalization":false}');
select public.set_pos_product_mapping_v1(jsonb_build_object('connectionId',(select connection_id from authority_camera),'itemId',pg_temp.item('Shelf'),
 'catalogId','SHELF','variantKey','EACH','fromUnit','each','numerator','1','denominator','1','evidence','Exact physical stock pool confirmed'));
reset role;
update public.source_connections set status='active' where id=(select connection_id from authority_camera);
select test_set_auth_uid(current_setting('test.dead.owner')::uuid);
select public.control_stock_authority_v1(jsonb_build_object('requestId',gen_random_uuid(),'connectionId',(select connection_id from authority_camera),'itemId',pg_temp.item('Shelf'),
 'mode','movement_derived','action','activate','quantity','5','asOf',clock_timestamp(),'watermark','test-count','evidence','Five counted bottles after the POS sale'));
reset role;
update org_settings set value='true' where organization_id=current_setting('test.dead.org')::uuid and key='vision.auto_apply_enabled';
insert into dead_cases values('controlled',pg_temp.reading('Shelf','taken',5,4,interval '0'));
select is(pg_temp.on_hand('Shelf'),5,'automatic camera result cannot independently subtract a POS-controlled sale');
select is((select status from public.inference_results where id=(select id from dead_cases where label='controlled')),'needs_review','observation remains reviewable');
select is((select reason from camera_attribution.stock_order_hold((select id from dead_cases where label='controlled'),pg_temp.item('Shelf'))),
 'POS-controlled stock: reconcile the observation without another sale deduction','actual camera boundary reports the stock authority conflict');
select test_set_auth_uid(current_setting('test.dead.owner')::uuid);
select throws_ok(pg_temp.approve((select id from dead_cases where label='controlled'),'Shelf',-1),'23505','conflict: This count is source-controlled; use Stock reconciliation','manual camera approval cannot override POS authority');
select is(pg_temp.on_hand('Shelf'),5,'human approval leaves the same five on hand');
reset role;
select throws_ok(format('select public.apply_inventory_change(%L::uuid,%L::uuid,-1,%L)',current_setting('test.dead.org'),pg_temp.item('Shelf'),'camera'),
 '23505','conflict: This count is source-controlled; use Stock reconciliation','final ledger boundary also refuses a bypass from an automatic caller');
select is(pg_temp.on_hand('Shelf'),5,'all attempted camera paths preserve stock');
select * from finish();
rollback;
