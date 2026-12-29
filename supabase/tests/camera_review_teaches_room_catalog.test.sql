-- PM-514 (20261024062000_camera_review_teaches_room_catalog.sql): a name a
-- person taught on a review card reaches the next room-catalog reading as a
-- one-tap suggestion, never overrides the model, never fills an uncertain or
-- ambiguous answer, never writes stock, saves the camera-semantic-v1 key on
-- review, is corrected when a person names a different item, and nothing is
-- learned from a placeholder or an unidentified grab.
\i supabase/tests/setup.sql
begin;
select no_plan();

do $$
declare o uuid; u uuid; a uuid; c uuid; c3 uuid; l uuid; r uuid; r2 uuid; r3 uuid; box jsonb;
  dish uuid; hand uuid; floor uuid; bar uuid; i uuid;
begin
  perform set_config('request.jwt.claim.role','service_role',true);
  select org_id,user_id into o,u from test_make_camera_org('camera_review_teaches');
  insert into locations(organization_id,name) values(o,'Building') returning id into l;
  insert into rooms(organization_id,location_id,name) values(o,l,'Pantry') returning id into r;
  insert into rooms(organization_id,location_id,name) values(o,l,'Stockroom') returning id into r2;
  insert into rooms(organization_id,location_id,name) values(o,l,'Closet') returning id into r3;
  insert into agents(organization_id,name,token_hash,status)
    values(o,'Desktop','review-teaches-test-token','online') returning id into a;
  box := '{"x":0.1,"y":0.1,"width":0.7,"height":0.8}';
  insert into cameras(organization_id,label,connection_type,status,agent_ref,room_id,needs_credentials,
    frame_egress_acknowledged_at,frame_egress_acknowledged_by)
    values(o,'Pantry','rtsp','active',a,r,false,now(),u) returning id into c;
  insert into zones(organization_id,camera_id,label,bounding_box) values(o,c,'Inventory area',box);
  insert into cameras(organization_id,label,connection_type,status,agent_ref,room_id,needs_credentials,
    frame_egress_acknowledged_at,frame_egress_acknowledged_by)
    values(o,'Closet','rtsp','active',a,r3,false,now(),u) returning id into c3;
  insert into zones(organization_id,camera_id,label,bounding_box) values(o,c3,'Inventory area',box);
  insert into canonical_items(canonical_name,vertical,category,unit_of_measure)
    values('Dish soap','other','supplies','bottle') returning id into dish;
  insert into canonical_items(canonical_name,vertical,category,unit_of_measure)
    values('Hand soap','other','supplies','bottle') returning id into hand;
  insert into canonical_items(canonical_name,vertical,category,unit_of_measure)
    values('Floor cleaner','other','supplies','bottle') returning id into floor;
  insert into canonical_items(canonical_name,vertical,category,unit_of_measure)
    values('Liquid hand soap','other','supplies','bottle') returning id into bar;
  insert into inventory_items(organization_id,room_id,canonical_item_id,display_name,quantity_on_hand,created_at)
    values(o,r,dish,'Dish soap',10,now()-interval '1 day') returning id into i;
  perform set_config('test.teach.dish_item',i::text,true);
  insert into inventory_items(organization_id,room_id,canonical_item_id,display_name,quantity_on_hand,created_at)
    values(o,r,hand,'Hand soap',10,now()-interval '1 day') returning id into i;
  perform set_config('test.teach.hand_item',i::text,true);
  insert into inventory_items(organization_id,room_id,canonical_item_id,display_name,quantity_on_hand,created_at)
    values(o,r,bar,'Liquid hand soap',10,now()-interval '1 day') returning id into i;
  perform set_config('test.teach.bar_item',i::text,true);
  insert into inventory_items(organization_id,room_id,canonical_item_id,display_name,quantity_on_hand,created_at)
    values(o,r2,floor,'Floor cleaner',10,now()-interval '1 day');
  insert into inventory_items(organization_id,room_id,canonical_item_id,display_name,quantity_on_hand,created_at)
    values(o,r3,dish,'Dish soap',10,now()-interval '1 day') returning id into i;
  perform set_config('test.teach.closet_dish_item',i::text,true);
  -- An accepted policy for the closet camera: a model choice there writes on its
  -- own, which proves a taught name does not.
  insert into org_settings(organization_id,key,value) values
    (o,'vision.auto_apply_enabled','true'),
    (o,'vision.semantic_accepted_policy',jsonb_build_object('model_id','sha256:'||repeat('a',64),
      'policy_id','sha256:'||repeat('b',64),'evaluation_receipt_sha256',repeat('c',64),
      'camera_id',c3,'room_id',r3,'config_revision',public.camera_monitoring_config_revision(r3,box)))
    on conflict(organization_id,key) do update set value=excluded.value;
  perform set_config('test.teach.org',o::text,true);
  perform set_config('test.teach.owner',u::text,true);
  perform set_config('test.teach.agent',a::text,true);
  perform set_config('test.teach.camera',c::text,true);
  perform set_config('test.teach.closet_camera',c3::text,true);
  perform set_config('test.teach.room',r::text,true);
  perform set_config('test.teach.closet',r3::text,true);
  perform set_config('test.teach.dish',dish::text,true);
  perform set_config('test.teach.hand',hand::text,true);
  perform set_config('test.teach.floor',floor::text,true);
  perform set_config('test.teach.bar',bar::text,true);
end $$;

-- Dawn's full label, as the camera reads it.
create function pg_temp.dawn() returns jsonb language sql as $$
  select '{"name":"Ultra Dish Soap","brand":"Dawn","variant":"","size":"19.4 fl oz","package_type":"bottle"}'::jsonb
$$;
create function pg_temp.dawn_key() returns text language sql as $$
  select 'camera-semantic-v1:'||encode(sha256(convert_to(
    jsonb_build_array('ultra dish soap','dawn','','19.4 fl oz','bottle')::text,'UTF8')),'hex')
$$;
-- File one reading in the Pantry (or the closet) and run the real gate. p_item
-- names the model's choice for 'matched'; p_counted adds valid counted evidence
-- of one package taken from p_before.
create function pg_temp.reading(p_status text, p_product jsonb default pg_temp.dawn(),
  p_item text default null, p_counted boolean default false, p_before integer default 10,
  p_room text default current_setting('test.teach.room'),
  p_snapshot text default null, p_event jsonb default '{}', p_added boolean default false) returns uuid language plpgsql as $$
declare r uuid := p_room::uuid; c uuid; b jsonb; s jsonb; result_id uuid;
  v_label text;
begin
  select id into c from cameras where room_id=r and organization_id=current_setting('test.teach.org')::uuid;
  select bounding_box into b from zones where camera_id=c and label='Inventory area' limit 1;
  v_label := concat_ws(' ',nullif(p_product->>'brand',''),p_product->>'name',
    nullif(p_product->>'variant',''),nullif(p_product->>'size',''));
  s := jsonb_build_object('contract','semantic-v1','event_type','product_change',
    'semantic',jsonb_build_object('product',p_product,'quantity',1,'quantity_basis','package_count',
      'direction',case when p_added then 'added' else 'taken' end,'model_id','sha256:'||repeat('a',64),'policy_id','sha256:'||repeat('b',64)),
    'catalog_selection',jsonb_build_object('contract','room-catalog-v1',
      'snapshot_id',coalesce(p_snapshot,camera_attribution.room_product_catalog(
        current_setting('test.teach.org')::uuid,r)->>'snapshot_id'),
      'status',p_status,'inventory_item_id',p_item),
    'observed_label',jsonb_build_object('visible_text',v_label,'identity_readable',true)) || p_event;
  if p_status is null then s := s - 'catalog_selection'; end if;
  if p_counted then
    s := s || jsonb_build_object('quantity_evidence',jsonb_build_object('kind','individual',
      'packages_moved',1,'units_per_package',1,'label_text','','before',p_before,'after',p_before+case when p_added then 1 else -1 end));
  end if;
  insert into inference_results(organization_id,camera_id,agent_ref,source_room_id,captured_at,created_at,
    agent_request_id,summary,deltas,status,monitoring_config_revision,source_monitoring_box)
  values(current_setting('test.teach.org')::uuid,c,current_setting('test.teach.agent')::uuid,r,
    clock_timestamp(),clock_timestamp(),gen_random_uuid()::text,s,
    jsonb_build_array(jsonb_build_object('class_name',v_label,'quantity',case when p_added then 1 else -1 end,'quantity_basis','package_count')),
    'pending',public.camera_monitoring_config_revision(r,b),b) returning id into result_id;
  perform public.apply_inference_result(result_id);
  return result_id;
end $$;
-- What the gate left: status/review_reason/stamp reason/suggested room item.
create function pg_temp.left(p_result uuid) returns text language sql as $$
  select status||'/'||coalesce(summary->>'review_reason','-')||'/'
    ||coalesce(summary->'catalog_suggestion'->>'reason','-')||'/'
    ||coalesce(case pending_deltas->0->>'suggested_inventory_item_id'
      when current_setting('test.teach.dish_item') then 'dish'
      when current_setting('test.teach.hand_item') then 'hand'
      when current_setting('test.teach.closet_dish_item') then 'closet dish'
      when current_setting('test.teach.bar_item') then 'liquid soap'
      else pending_deltas->0->>'suggested_inventory_item_id' end,'none')
  from inference_results where id=p_result
$$;
create function pg_temp.approve(p_result uuid, p_item text) returns void language plpgsql as $$
begin
  perform public.approve_inference_result_items(p_result,jsonb_build_array(jsonb_build_object(
    'source_index',0,'inventory_item_id',p_item,'quantity',-1)));
end $$;
create function pg_temp.aliases() returns text language sql as $$
  select coalesce(string_agg(alias||'>'||case canonical_item_id::text
      when current_setting('test.teach.dish') then 'dish'
      when current_setting('test.teach.hand') then 'hand'
      when current_setting('test.teach.floor') then 'floor' else '?' end||'/'||source,
    ', ' order by lower(alias)),'')
  from org_item_aliases where organization_id=current_setting('test.teach.org')::uuid
$$;
create function pg_temp.key_target(p_key text default pg_temp.dawn_key()) returns text language sql as $$
  select coalesce((select case canonical_item_id::text
      when current_setting('test.teach.dish') then 'dish'
      when current_setting('test.teach.hand') then 'hand'
      when current_setting('test.teach.bar') then 'liquid soap' else '?' end||'/'||source
    from item_identifiers where organization_id=current_setting('test.teach.org')::uuid
      and identifier_type='custom' and identifier_value=p_key and vendor_id is null),'none')
$$;
create temp table teach_cases(label text primary key,id uuid);
-- Reviews run as the owner, as camera_room_catalog_review.test.sql does.
select set_config('request.jwt.claim.sub',current_setting('test.teach.owner'),true);

-- The helpers are private and fixed.
select ok(not has_function_privilege('authenticated','camera_attribution.is_placeholder_label(text)','EXECUTE')
  and not has_function_privilege('service_role','camera_attribution.is_placeholder_label(text)','EXECUTE')
  and not has_function_privilege('anon','camera_attribution.is_placeholder_label(text)','EXECUTE'),
  'the placeholder check has no grant');
select ok(not has_function_privilege('authenticated','camera_attribution.taught_room_row(uuid,uuid,text)','EXECUTE')
  and not has_function_privilege('service_role','camera_attribution.taught_room_row(uuid,uuid,text)','EXECUTE')
  and not has_function_privilege('authenticated',
    'camera_attribution.catalog_row_reason(uuid,uuid,uuid,text,integer,boolean,jsonb)','EXECUTE')
  and not has_function_privilege('service_role',
    'camera_attribution.catalog_row_reason(uuid,uuid,uuid,text,integer,boolean,jsonb)','EXECUTE'),
  'the taught-name lookup and the row checks have no grant');
select is((select provolatile::text||'/'||array_to_string(proconfig,',') from pg_proc
    where oid='camera_attribution.is_placeholder_label(text)'::regprocedure),
  'i/search_path=""','the placeholder check is immutable and resolves nothing through the search path');
select results_eq($$select camera_attribution.is_placeholder_label(v) from (values
    (null::text),(''),('   '),('Unidentified grab'),('Unidentified shelf activity'),('Unidentified item'),
    ('UNKNOWN  ITEM'),('unresolved_activity'),('action_unknown'),(' Product '),('item'),('n/a')) t(v)$$,
  $$select true from generate_series(1,12)$$,'empty, unidentified and generic labels are placeholders');
select results_eq($$select camera_attribution.is_placeholder_label(v) from (values
    ('Dawn Ultra Dish Soap'),('Itemized receipts'),('Product 19'),('Unknown Mortals vinyl')) t(v)$$,
  $$select false from generate_series(1,4)$$,'a label that names something is not a placeholder');

-- 1. Nothing taught yet: the model's not_on_list leaves no suggestion.
insert into teach_cases values('first',pg_temp.reading('not_on_list'));
select is(pg_temp.left((select id from teach_cases where label='first')),
  'needs_review/semantic_policy_not_accepted/not_matched/none',
  'before anything is taught, a not-on-list reading has no suggestion');

-- 2. A person names the item: the label and the reading's key are learned.
select lives_ok(format('select pg_temp.approve(%L::uuid,%L)',
  (select id from teach_cases where label='first'),current_setting('test.teach.dish_item')),
  'a reviewer names Dish soap for the Dawn reading');
select is(pg_temp.aliases(),'Dawn Ultra Dish Soap 19.4 fl oz>dish/camera_review',
  'naming the item teaches the camera label');
select is(pg_temp.key_target(),'dish/camera_review','naming the item saves the reading''s camera-semantic-v1 key');
select is((select quantity_on_hand from inventory_items where id=current_setting('test.teach.dish_item')::uuid),9,
  'the named item takes the take');

-- 3. The next reading of that label gets the taught item as its one tap.
insert into teach_cases values('second',pg_temp.reading('not_on_list'));
select is(pg_temp.left((select id from teach_cases where label='second')),
  'needs_review/semantic_policy_not_accepted/alias_matched/dish',
  'a taught name reaches the next not-on-list reading as an alias_matched suggestion');
select is((select count(*)::integer from inventory_changes
    where inference_result_id=(select id from teach_cases where label='second')),0,
  'the taught suggestion writes nothing');
select is((select (select count(*) from jsonb_object_keys(summary->'catalog_suggestion'))::integer
    from inference_results where id=(select id from teach_cases where label='second')),2,
  'the stamp keeps exactly its two keys');
insert into teach_cases values('respaced',pg_temp.reading('not_on_list',
  '{"name":"ULTRA  dish soap","brand":" dawn","variant":"","size":"19.4 FL OZ","package_type":"bottle"}'));
select is(pg_temp.left((select id from teach_cases where label='respaced')),
  'needs_review/semantic_policy_not_accepted/alias_matched/dish',
  'the label is compared as camera text: case and spacing do not matter');

-- 4. A model choice is never overridden, and doubt is never filled.
insert into teach_cases values('model_matched',pg_temp.reading('matched',p_item=>current_setting('test.teach.hand_item')));
select is(pg_temp.left((select id from teach_cases where label='model_matched')),
  'needs_review/semantic_policy_not_accepted/survived/hand',
  'a matched model choice keeps its own suggestion over the taught name');
update inventory_items set unit='case' where id=current_setting('test.teach.hand_item')::uuid;
insert into teach_cases values('model_matched_failing',pg_temp.reading('matched',p_item=>current_setting('test.teach.hand_item')));
select is(pg_temp.left((select id from teach_cases where label='model_matched_failing')),
  'needs_review/semantic_policy_not_accepted/unit_mismatch/none',
  'a matched choice that fails its checks is not replaced by the taught name');
update inventory_items set unit=null where id=current_setting('test.teach.hand_item')::uuid;
insert into teach_cases values('uncertain',pg_temp.reading('uncertain'));
select is(pg_temp.left((select id from teach_cases where label='uncertain')),
  'needs_review/semantic_policy_not_accepted/not_matched/none',
  'an uncertain answer, which may be the route''s demotion of a match, is never filled');
insert into teach_cases values('malformed',pg_temp.reading('not_on_list',p_item=>current_setting('test.teach.dish_item')));
select is(pg_temp.left((select id from teach_cases where label='malformed')),
  'needs_review/semantic_policy_not_accepted/not_matched/none',
  'a not-on-list answer that names an item breaks the contract and is not filled');

-- 5. The taught row must still pass every check a model choice passes.
insert into teach_cases values('box',pg_temp.reading('not_on_list',
  pg_temp.dawn()||'{"package_type":"box"}'));
select is(pg_temp.left((select id from teach_cases where label='box')),
  'needs_review/semantic_policy_not_accepted/not_matched/none',
  'a taught name for a reading in another package is held back by the unit check');
insert into teach_cases values('stale',pg_temp.reading('not_on_list',p_snapshot=>'sha256:'||repeat('2',64)));
select is(pg_temp.left((select id from teach_cases where label='stale')),
  'needs_review/semantic_policy_not_accepted/not_matched/none',
  'a reading made from another list snapshot is not filled');
update inventory_items set quantity_on_hand=0 where id=current_setting('test.teach.dish_item')::uuid;
insert into teach_cases values('empty',pg_temp.reading('not_on_list'));
select is(pg_temp.left((select id from teach_cases where label='empty')),
  'needs_review/semantic_policy_not_accepted/not_matched/none',
  'a take from a row with nothing recorded is not filled');
update inventory_items set quantity_on_hand=9 where id=current_setting('test.teach.dish_item')::uuid;
insert into teach_cases values('unresolved',pg_temp.reading('not_on_list',
  p_event=>'{"event_type":"unresolved_activity"}'));
select is(pg_temp.left((select id from teach_cases where label='unresolved')),
  'needs_review/semantic_policy_not_accepted/not_matched/none',
  'an unresolved event is never filled from a taught name');

-- 6. Ambiguity and other rooms give no suggestion.
insert into org_item_aliases(organization_id,canonical_item_id,alias,source)
  values(current_setting('test.teach.org')::uuid,current_setting('test.teach.hand')::uuid,
    'Dawn  Ultra Dish Soap 19.4 fl oz','camera_review');
insert into teach_cases values('ambiguous',pg_temp.reading('not_on_list'));
select is(pg_temp.left((select id from teach_cases where label='ambiguous')),
  'needs_review/semantic_policy_not_accepted/not_matched/none',
  'a label taught to two products gives no suggestion');
delete from org_item_aliases where alias='Dawn  Ultra Dish Soap 19.4 fl oz';
insert into org_item_aliases(organization_id,canonical_item_id,alias,source)
  values(current_setting('test.teach.org')::uuid,current_setting('test.teach.floor')::uuid,
    'Pine-Sol Lavender 40 oz','camera_review'),
  (current_setting('test.teach.org')::uuid,current_setting('test.teach.hand')::uuid,
    'Softsoap Aloe 7.5 fl oz','manual');
insert into teach_cases values('elsewhere',pg_temp.reading('not_on_list',
  '{"name":"Pine-Sol","brand":"","variant":"Lavender","size":"40 oz","package_type":"bottle"}'));
select is(pg_temp.left((select id from teach_cases where label='elsewhere')),
  'needs_review/semantic_policy_not_accepted/not_matched/none',
  'a label taught to a product stocked only in another room gives no suggestion here');
insert into teach_cases values('hand_entered',pg_temp.reading('not_on_list',
  '{"name":"Softsoap","brand":"","variant":"Aloe","size":"7.5 fl oz","package_type":"bottle"}'));
select is(pg_temp.left((select id from teach_cases where label='hand_entered')),
  'needs_review/semantic_policy_not_accepted/not_matched/none',
  'a hand-entered name never suggests on its own: review could not correct it');
delete from org_item_aliases where alias in ('Pine-Sol Lavender 40 oz','Softsoap Aloe 7.5 fl oz');
insert into org_item_aliases(organization_id,canonical_item_id,alias,source)
  values(current_setting('test.teach.org')::uuid,current_setting('test.teach.dish')::uuid,'Unknown item','camera_review');
insert into teach_cases values('placeholder_lookup',pg_temp.reading('not_on_list',
  '{"name":"Unknown item","brand":"","variant":"","size":"","package_type":"bottle"}'));
select is(pg_temp.left((select id from teach_cases where label='placeholder_lookup')),
  'needs_review/semantic_policy_not_accepted/not_matched/none',
  'a placeholder label is never looked up, even if a name was stored for it');
delete from org_item_aliases where alias='Unknown item';

-- 7. A taught name never writes stock, even where the model's choice would.
insert into teach_cases values('closet_model',pg_temp.reading('matched',p_item=>current_setting('test.teach.closet_dish_item'),
  p_counted=>true,p_room=>current_setting('test.teach.closet')));
select is((select status from inference_results where id=(select id from teach_cases where label='closet_model')),
  'approved','control: the closet''s accepted policy writes a counted model choice on its own');
insert into teach_cases values('closet_taught',pg_temp.reading('not_on_list',p_counted=>true,p_before=>9,
  p_room=>current_setting('test.teach.closet')));
select is(pg_temp.left((select id from teach_cases where label='closet_taught')),
  'needs_review/semantic_policy_not_accepted/alias_matched/closet dish',
  'the same counted reading reached through a taught name waits for a person');
select is((select count(*)::integer from inventory_changes
    where inference_result_id=(select id from teach_cases where label='closet_taught')),0,
  'a taught name never reaches the counted automatic write');
insert into teach_cases values('closet_bad_evidence',pg_temp.reading('not_on_list',p_counted=>true,
  p_room=>current_setting('test.teach.closet'),
  p_event=>'{"observed_label":{"visible_text":"Something else","identity_readable":true}}'));
select is(pg_temp.left((select id from teach_cases where label='closet_bad_evidence')),
  'needs_review/semantic_policy_not_accepted/not_matched/none',
  'counted evidence the database refuses is never filled from a taught name');

-- 8. A one tap confirms the suggestion: it saves the key, teaches no new name.
insert into teach_cases values('softsoap',pg_temp.reading('matched',
  '{"name":"Hand Soap","brand":"Softsoap","variant":"Aloe","size":"7.5 fl oz","package_type":"bottle"}',
  current_setting('test.teach.bar_item')));
select is(pg_temp.left((select id from teach_cases where label='softsoap')),
  'needs_review/semantic_policy_not_accepted/survived/liquid soap','the model''s Softsoap choice is a one tap');
select lives_ok(format('select pg_temp.approve(%L::uuid,%L)',
  (select id from teach_cases where label='softsoap'),current_setting('test.teach.bar_item')),
  'a reviewer confirms the one tap');
select is(pg_temp.key_target('camera-semantic-v1:'||encode(sha256(convert_to(
    jsonb_build_array('hand soap','softsoap','aloe','7.5 fl oz','bottle')::text,'UTF8')),'hex')),
  'liquid soap/camera_review','confirming the suggestion saves the reading''s key');
select is(pg_temp.aliases(),'Dawn Ultra Dish Soap 19.4 fl oz>dish/camera_review',
  'confirming the suggestion in one tap teaches no name');
select lives_ok(format('select pg_temp.approve(%L::uuid,%L)',
  (select id from teach_cases where label='second'),current_setting('test.teach.dish_item')),
  'a reviewer confirms the taught one tap');
select is(pg_temp.aliases(),'Dawn Ultra Dish Soap 19.4 fl oz>dish/camera_review',
  'confirming a taught one tap leaves the name as it was');
select is(pg_temp.key_target(),'dish/camera_review','and the key as it was');

-- 9. Correction: naming a different item on a taught card repoints what review taught.
select lives_ok(format('select pg_temp.approve(%L::uuid,%L)',
  (select id from teach_cases where label='respaced'),current_setting('test.teach.hand_item')),
  'a reviewer names Hand soap on a card the taught name suggested as Dish soap');
select is(pg_temp.aliases(),'Dawn Ultra Dish Soap 19.4 fl oz>hand/camera_review',
  'the wrong teaching now leads to the item the person named');
select is((select created_by::text from org_item_aliases where organization_id=current_setting('test.teach.org')::uuid
    and alias='Dawn Ultra Dish Soap 19.4 fl oz'),current_setting('test.teach.owner'),
  'the repointed name is attributed to the person who corrected it');
select is(pg_temp.key_target(),'hand/camera_review','the review-saved key is repointed too');
insert into teach_cases values('after_correction',pg_temp.reading('not_on_list'));
select is(pg_temp.left((select id from teach_cases where label='after_correction')),
  'needs_review/semantic_policy_not_accepted/alias_matched/hand',
  'the next reading suggests the corrected item');
-- Naming a different item on a card the model chose keeps the first name, as before.
select lives_ok(format('select pg_temp.approve(%L::uuid,%L)',
  (select id from teach_cases where label='model_matched'),current_setting('test.teach.dish_item')),
  'a reviewer names Dish soap on a card the model matched to Hand soap');
select is(pg_temp.aliases(),'Dawn Ultra Dish Soap 19.4 fl oz>hand/camera_review',
  'outside a taught suggestion, the first name a label was taught still wins');
select is(pg_temp.key_target(),'hand/camera_review','and so does the first key');

-- 10. Nothing is learned from a placeholder or an unidentified grab.
insert into teach_cases values('generic_name',pg_temp.reading('not_on_list',
  '{"name":"Product","brand":"Kirkland","variant":"","size":"32 oz","package_type":"bottle"}'));
select lives_ok(format('select pg_temp.approve(%L::uuid,%L)',
  (select id from teach_cases where label='generic_name'),current_setting('test.teach.dish_item')),
  'a reviewer names an item for a reading whose product name was generic');
select is((select count(*)::integer from org_item_aliases where organization_id=current_setting('test.teach.org')::uuid
    and lower(alias) like 'kirkland%'),0,'a generic product name teaches no name');
select is(pg_temp.key_target('camera-semantic-v1:'||encode(sha256(convert_to(
    jsonb_build_array('product','kirkland','','32 oz','bottle')::text,'UTF8')),'hex')),
  'none','and saves no key');
insert into teach_cases values('no_size',pg_temp.reading('not_on_list',
  '{"name":"Glass Cleaner","brand":"Windex","variant":"","size":"","package_type":"bottle"}'));
select lives_ok(format('select pg_temp.approve(%L::uuid,%L)',
  (select id from teach_cases where label='no_size'),current_setting('test.teach.dish_item')),
  'a reviewer names an item for a reading with no size');
select is((select count(*)::integer from item_identifiers where organization_id=current_setting('test.teach.org')::uuid
    and identifier_value='camera-semantic-v1:'||encode(sha256(convert_to(
      jsonb_build_array('glass cleaner','windex','','','bottle')::text,'UTF8')),'hex')),0,
  'a reading without a readable size saves no key: two packagings would share it');
select is((select count(*)::integer from org_item_aliases where organization_id=current_setting('test.teach.org')::uuid
    and alias='Windex Glass Cleaner'),1,'it still teaches its label, as before');
-- An unidentified grab: the web files it as unresolved_activity with a
-- placeholder subject and no product.
do $$ declare r uuid := current_setting('test.teach.room')::uuid; c uuid := current_setting('test.teach.camera')::uuid;
  b jsonb; result_id uuid;
begin
  select bounding_box into b from zones where camera_id=c and label='Inventory area' limit 1;
  insert into inference_results(organization_id,camera_id,agent_ref,source_room_id,captured_at,created_at,
    agent_request_id,summary,pending_deltas,status,monitoring_config_revision,source_monitoring_box)
  values(current_setting('test.teach.org')::uuid,c,current_setting('test.teach.agent')::uuid,r,
    clock_timestamp(),clock_timestamp(),gen_random_uuid()::text,
    '{"contract":"text-v1","event_type":"unresolved_activity","review_reason":"action_unknown"}',
    '[{"source_index":0,"class_name":"Dawn Ultra Dish Soap 19.4 fl oz","quantity":-1,"quantity_basis":"package_count"}]',
    'needs_review',public.camera_monitoring_config_revision(r,b),b) returning id into result_id;
  perform set_config('test.teach.unresolved_grab',result_id::text,true);
  insert into inference_results(organization_id,camera_id,agent_ref,source_room_id,captured_at,created_at,
    agent_request_id,summary,pending_deltas,status,monitoring_config_revision,source_monitoring_box)
  values(current_setting('test.teach.org')::uuid,c,current_setting('test.teach.agent')::uuid,r,
    clock_timestamp(),clock_timestamp(),gen_random_uuid()::text,
    '{"contract":"text-v1","event_type":"product_change"}',
    '[{"source_index":0,"class_name":"Unidentified grab","quantity":-1,"quantity_basis":"package_count"}]',
    'needs_review',public.camera_monitoring_config_revision(r,b),b) returning id into result_id;
  perform set_config('test.teach.placeholder_grab',result_id::text,true);
end $$;
select lives_ok(format('select pg_temp.approve(%L::uuid,%L)',
  current_setting('test.teach.unresolved_grab'),current_setting('test.teach.dish_item')),
  'a reviewer names an item for an unidentified grab');
select lives_ok(format('select pg_temp.approve(%L::uuid,%L)',
  current_setting('test.teach.placeholder_grab'),current_setting('test.teach.dish_item')),
  'a reviewer names an item for a grab filed under a placeholder label');
select is(pg_temp.aliases(),'Dawn Ultra Dish Soap 19.4 fl oz>hand/camera_review, Windex Glass Cleaner>dish/camera_review',
  'neither an unresolved event nor a placeholder label teaches or repoints a name');

-- 12. Autonomous mode (20261022200000, PM-497) writes a counted model choice in any
-- room, and a taught name still waits for a person. Last, because it writes stock.
update org_settings set value=jsonb_build_object('mode','autonomous')
  where organization_id=current_setting('test.teach.org')::uuid
    and key='vision.semantic_accepted_policy';
insert into teach_cases values('autonomous_model',pg_temp.reading('matched',
  '{"name":"Hand Soap","brand":"Softsoap","variant":"Aloe","size":"7.5 fl oz","package_type":"bottle"}',
  current_setting('test.teach.bar_item'),p_counted=>true,
  p_before=>(select quantity_on_hand from inventory_items
    where id=current_setting('test.teach.bar_item')::uuid)));
select is((select status||'/'||coalesce(summary->>'review_reason','-') from inference_results
    where id=(select id from teach_cases where label='autonomous_model')),'approved/-',
  'control: autonomous mode writes a counted model choice where no exact policy applies');
-- Its before count is the record's, so only the taught-name guard keeps it from writing.
insert into teach_cases values('autonomous_taught',pg_temp.reading('not_on_list',p_counted=>true,
  p_before=>(select quantity_on_hand from inventory_items
    where id=current_setting('test.teach.hand_item')::uuid)));
select is(pg_temp.left((select id from teach_cases where label='autonomous_taught')),
  'needs_review/semantic_policy_not_accepted/alias_matched/hand',
  'under autonomous mode a counted reading reached through a taught name waits for a person');
select is((select count(*)::integer from inventory_changes
    where inference_result_id=(select id from teach_cases where label='autonomous_taught')),0,
  'a taught name never reaches the automatic write in autonomous mode either');

-- Clear earlier questions so ordering cannot mask identity authority here.
update inference_results set status='rejected',pending_deltas='[]'
  where organization_id=current_setting('test.teach.org')::uuid and status='needs_review';
-- Newly saved review keys cannot authorize a legacy automatic write either.
update org_settings set value=jsonb_build_object('model_id','sha256:'||repeat('a',64),
  'policy_id','sha256:'||repeat('b',64),'evaluation_receipt_sha256',repeat('c',64))
  where organization_id=current_setting('test.teach.org')::uuid and key='vision.semantic_accepted_policy';
insert into teach_cases values('legacy_review_key',pg_temp.reading(null));
select is((select status from inference_results where id=(select id from teach_cases where label='legacy_review_key')),
  'needs_review','a newly review-saved identity key never grants legacy automatic authority');
select is((select count(*)::integer from inventory_changes where inference_result_id=
  (select id from teach_cases where label='legacy_review_key')),0,'legacy review key writes no stock');

update inference_results set status='rejected',pending_deltas='[]'
  where organization_id=current_setting('test.teach.org')::uuid and status='needs_review';
-- Drift is automatic authority too: a taught suggestion does not enter it.
update org_settings set value=jsonb_build_object('mode','autonomous')
  where organization_id=current_setting('test.teach.org')::uuid and key='vision.semantic_accepted_policy';
update camera_attribution.autonomy_drift set organization_ids=array[current_setting('test.teach.org')::uuid],reason='test';
insert into teach_cases values('drift_taught',pg_temp.reading('not_on_list',p_counted=>true,p_before=>100));
select is(pg_temp.left((select id from teach_cases where label='drift_taught')),
  'needs_review/semantic_policy_not_accepted/alias_matched/hand','drift never upgrades a taught suggestion to stock authority');
select is((select count(*)::integer from inventory_changes where inference_result_id=
  (select id from teach_cases where label='drift_taught')),0,'taught drift suggestion writes no stock');

-- Off-list additions that already have a taught room identity stay review-only.
insert into teach_cases values('added_taught',pg_temp.reading('not_on_list',p_counted=>true,p_before=>5,p_added=>true));
select is(pg_temp.left((select id from teach_cases where label='added_taught')),
  'needs_review/semantic_policy_not_accepted/alias_matched/hand','an added taught product suggests the existing row without auto-intake');
select is((select count(*)::integer from inventory_changes where inference_result_id=
  (select id from teach_cases where label='added_taught')),0,'a taught addition writes no stock');
select * from finish();
rollback;
