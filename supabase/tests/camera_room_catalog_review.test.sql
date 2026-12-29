\i supabase/tests/setup.sql
begin;
select no_plan();

do $$
declare o uuid; u uuid; a uuid; c uuid; r uuid; r2 uuid; l uuid; ci uuid; i uuid;
  foreign_org uuid; foreign_user uuid; foreign_room uuid;
begin
  perform set_config('request.jwt.claim.role','service_role',true);
  select org_id,user_id into o,u from test_make_camera_org('camera_room_catalog');
  insert into locations(organization_id,name) values(o,'Building') returning id into l;
  insert into rooms(organization_id,location_id,name) values(o,l,'Pantry') returning id into r;
  insert into rooms(organization_id,location_id,name) values(o,l,'Other room') returning id into r2;
  insert into agents(organization_id,name,token_hash,status)
    values(o,'Desktop','room-catalog-test-token','online') returning id into a;
  insert into cameras(organization_id,label,connection_type,status,agent_ref,room_id,needs_credentials,
    frame_egress_acknowledged_at,frame_egress_acknowledged_by)
    values(o,'Pantry','rtsp','active',a,r,false,now(),u) returning id into c;
  insert into zones(organization_id,camera_id,label,bounding_box)
    values(o,c,'Inventory area','{"x":0.1,"y":0.1,"width":0.7,"height":0.8}');
  insert into canonical_items(canonical_name,vertical,category,unit_of_measure)
    values('Room rice','other','supplies','bag') returning id into ci;
  insert into inventory_items(organization_id,room_id,canonical_item_id,display_name,brand,unit,quantity_on_hand)
    values(o,r,ci,'Brown rice in room','Room brand','  bag  ',10) returning id into i;
  perform set_config('test.catalog.item',i::text,true);
  perform set_config('test.catalog.canonical',ci::text,true);
  insert into inventory_items(organization_id,room_id,canonical_item_id,display_name,quantity_on_hand)
    values(o,r2,ci,'Rice elsewhere',10) returning id into i;
  perform set_config('test.catalog.other_room_item',i::text,true);
  insert into inventory_items(organization_id,room_id,display_name,quantity_on_hand)
    values(o,r,'Unlinked item',5) returning id into i;
  perform set_config('test.catalog.unlinked_item',i::text,true);
  insert into org_settings(organization_id,key,value) values
    (o,'vision.auto_apply_enabled','true'),
    (o,'vision.semantic_accepted_policy',jsonb_build_object('model_id','sha256:'||repeat('a',64),
      'policy_id','sha256:'||repeat('b',64),'evaluation_receipt_sha256',repeat('c',64)))
    on conflict(organization_id,key) do update set value=excluded.value;
  select org_id,user_id into foreign_org,foreign_user from test_make_camera_org('camera_room_catalog_foreign');
  insert into locations(organization_id,name) values(foreign_org,'Foreign building') returning id into l;
  insert into rooms(organization_id,location_id,name) values(foreign_org,l,'Foreign room') returning id into foreign_room;
  insert into inventory_items(organization_id,room_id,canonical_item_id,display_name,quantity_on_hand)
    values(foreign_org,foreign_room,ci,'Foreign rice',10) returning id into i;
  perform set_config('test.catalog.foreign_item',i::text,true);
  perform set_config('test.catalog.foreign_org',foreign_org::text,true);
  perform set_config('test.catalog.foreign_room',foreign_room::text,true);
  perform set_config('test.catalog.org',o::text,true);
  perform set_config('test.catalog.owner',u::text,true);
  perform set_config('test.catalog.agent',a::text,true);
  perform set_config('test.catalog.camera',c::text,true);
  perform set_config('test.catalog.room',r::text,true);
  perform set_config('test.catalog.other_room',r2::text,true);
end $$;

create function pg_temp.catalog() returns jsonb language sql as $$
  select public.camera_room_product_catalog(current_setting('test.catalog.org')::uuid,current_setting('test.catalog.room')::uuid)
$$;
create function pg_temp.selection(p_item text default current_setting('test.catalog.item')) returns jsonb language sql as $$
  select jsonb_build_object('contract','room-catalog-v1','snapshot_id',pg_temp.catalog()->>'snapshot_id',
    'status','matched','inventory_item_id',p_item)
$$;
create function pg_temp.catalog_result(p_selection jsonb, p_event jsonb default '{}', p_product jsonb default '{}')
returns uuid language plpgsql as $$
declare r uuid := current_setting('test.catalog.room')::uuid; c uuid := current_setting('test.catalog.camera')::uuid;
  b jsonb; result_id uuid;
begin
  select bounding_box into b from zones where camera_id=c and label='Inventory area' order by created_at,id limit 1;
  insert into inference_results(organization_id,camera_id,agent_ref,source_room_id,captured_at,agent_request_id,
    summary,deltas,status,monitoring_config_revision,source_monitoring_box)
  values(current_setting('test.catalog.org')::uuid,c,current_setting('test.catalog.agent')::uuid,r,now(),gen_random_uuid()::text,
    jsonb_build_object('contract','semantic-v1','event_type','product_change',
      'semantic',jsonb_build_object('product',jsonb_build_object('name','Observed rice','brand','Visible brand',
        'variant','Brown','size','','package_type','bag')||p_product,
        'quantity',2,'quantity_basis','package_count','direction','taken',
        'model_id','sha256:'||repeat('a',64),'policy_id','sha256:'||repeat('b',64))||p_event,
      'catalog_selection',p_selection,'observed_label',jsonb_build_object('visible_text','Visible brand rice','identity_readable',true)),
    '[{"class_name":"Visible brand Observed rice Brown","quantity":-2,"quantity_basis":"package_count"}]',
    'pending',public.camera_monitoring_config_revision(r,b),b) returning id into result_id;
  return result_id;
end $$;
create function pg_temp.catalog_apply(p_selection jsonb, p_event jsonb default '{}', p_product jsonb default '{}')
returns uuid language plpgsql as $$
declare r uuid := pg_temp.catalog_result(p_selection,p_event,p_product);
begin perform public.apply_inference_result(r); return r; end $$;

select ok(has_function_privilege('service_role','public.camera_room_product_catalog(uuid,uuid)','EXECUTE'),
  'only the trusted service seam can request a room catalog');
select ok(not has_function_privilege('authenticated','public.camera_room_product_catalog(uuid,uuid)','EXECUTE'),
  'members cannot bypass the server organization and camera checks');
select ok(not has_function_privilege('anon','public.camera_room_product_catalog(uuid,uuid)','EXECUTE'),
  'anonymous callers cannot read the catalog');
select ok(not has_function_privilege('service_role','camera_attribution.room_product_catalog(uuid,uuid)','EXECUTE'),
  'the internal snapshot source has no direct service grant');
select ok(not has_function_privilege('service_role','camera_attribution.camera_unit_key(text)','EXECUTE')
  and not has_function_privilege('authenticated','camera_attribution.camera_unit_key(text)','EXECUTE')
  and not has_function_privilege('anon','camera_attribution.camera_unit_key(text)','EXECUTE')
  and not exists(select 1 from aclexplode((select proacl from pg_proc
    where oid='camera_attribution.camera_unit_key(text)'::regprocedure)) acl where acl.grantee=0),
  'the unit key is internal: no public, anon, member or service grant');
select is((select provolatile::text||'/'||proisstrict::text||'/'||array_to_string(proconfig,',') from pg_proc
    where oid='camera_attribution.camera_unit_key(text)'::regprocedure),
  'i/true/search_path=""','the unit key is immutable, strict and resolves nothing through the search path');
select is(camera_attribution.camera_unit_key(null),null,'a missing unit has no key');
select throws_ok(format('select public.camera_room_product_catalog(%L::uuid,%L::uuid)',
  current_setting('test.catalog.org'),current_setting('test.catalog.foreign_room')),
  'P0001','forbidden: room not in organization','the snapshot refuses mismatched tenant and room');
select is(pg_temp.catalog()->>'contract','room-catalog-v1','the catalog declares its exact wire contract');
select is(pg_temp.catalog()->>'room_id',current_setting('test.catalog.room'),'the snapshot binds its room');
select matches(pg_temp.catalog()->>'snapshot_id','^sha256:[a-f0-9]{64}$','the snapshot has a SHA256 identity');
select is(jsonb_array_length(pg_temp.catalog()->'items'),2,'only active items in the requested tenant and room appear');
select is((select item from jsonb_array_elements(pg_temp.catalog()->'items') item
  where item->>'inventory_item_id'=current_setting('test.catalog.item')),
  jsonb_build_object('inventory_item_id',current_setting('test.catalog.item'),
    'canonical_item_id',current_setting('test.catalog.canonical'),'display_name','Brown rice in room',
    'canonical_name','Room rice','brand','Room brand','unit_name','bag'),
  'catalog metadata uses actual room fields and the trimmed counting unit');
select is((select item from jsonb_array_elements(pg_temp.catalog()->'items') item
  where item->>'inventory_item_id'=current_setting('test.catalog.unlinked_item')),
  jsonb_build_object('inventory_item_id',current_setting('test.catalog.unlinked_item'),
    'canonical_item_id',null,'display_name','Unlinked item','canonical_name','','brand','','unit_name',''),
  'unlinked stock is represented honestly with null canonical identity and empty missing metadata');
select is((select array_agg(item->>'inventory_item_id') from jsonb_array_elements(pg_temp.catalog()->'items') item),
  (select array_agg(item->>'inventory_item_id' order by item->>'inventory_item_id') from jsonb_array_elements(pg_temp.catalog()->'items') item),
  'catalog ordering is deterministic');
create temp table initial_catalog as select pg_temp.catalog() as value;
update inventory_items set quantity_on_hand=11 where id=current_setting('test.catalog.item')::uuid;
select is(pg_temp.catalog()->>'snapshot_id',(select value->>'snapshot_id' from initial_catalog),
  'stock movements do not invalidate the identity snapshot');
update inventory_items set quantity_on_hand=10 where id=current_setting('test.catalog.item')::uuid;
update inventory_items set brand='Edited brand' where id=current_setting('test.catalog.item')::uuid;
select isnt(pg_temp.catalog()->>'snapshot_id',(select value->>'snapshot_id' from initial_catalog),
  'identity metadata changes invalidate the snapshot');
update inventory_items set brand='Room brand',unit=' ' where id=current_setting('test.catalog.item')::uuid;
select is((select item->>'unit_name' from jsonb_array_elements(pg_temp.catalog()->'items') item
  where item->>'inventory_item_id'=current_setting('test.catalog.item')),'bag','empty room unit falls back to the canonical unit');
update inventory_items set unit='  bag  ' where id=current_setting('test.catalog.item')::uuid;

create temp table catalog_cases(label text primary key,id uuid);
create temp table before_catalog_counts as select
  (select count(*) from canonical_items) as products,(select count(*) from item_identifiers) as identifiers,
  (select count(*) from org_item_aliases) as aliases;
insert into catalog_cases values('matched',pg_temp.catalog_apply(pg_temp.selection()));
select is((select status from inference_results where id=(select id from catalog_cases where label='matched')),
  'needs_review','a valid catalog match still waits for review with the old policy accepted');
select is((select summary->>'review_reason' from inference_results where id=(select id from catalog_cases where label='matched')),
  'semantic_policy_not_accepted','the existing reviewer path can answer the new reading');
select is((select pending_deltas from inference_results where id=(select id from catalog_cases where label='matched')),
  jsonb_build_array(jsonb_build_object('source_index',0,'class_name','Visible brand Observed rice Brown','quantity',-2,
    'quantity_basis','package_count','unit_name','bag','suggested_inventory_item_id',current_setting('test.catalog.item'))),
  'the proposal retains observed identity and measured count separately from the chosen room item');
select is((select summary->'observed_label' from inference_results where id=(select id from catalog_cases where label='matched')),
  '{"visible_text":"Visible brand rice","identity_readable":true}'::jsonb,'visible evidence is not replaced by catalog wording');
select is((select quantity_on_hand from inventory_items where id=current_setting('test.catalog.item')::uuid),10,
  'a catalog suggestion does not change authoritative stock');

insert into catalog_cases values
  ('foreign',pg_temp.catalog_apply(pg_temp.selection(current_setting('test.catalog.foreign_item')))),
  ('other_room',pg_temp.catalog_apply(pg_temp.selection(current_setting('test.catalog.other_room_item')))),
  ('unlinked',pg_temp.catalog_apply(pg_temp.selection(current_setting('test.catalog.unlinked_item')))),
  ('unknown',pg_temp.catalog_apply(pg_temp.selection(gen_random_uuid()::text))),
  ('uncertain',pg_temp.catalog_apply(pg_temp.selection()||'{"status":"uncertain","inventory_item_id":null}')),
  ('not_on_list',pg_temp.catalog_apply(pg_temp.selection()||'{"status":"not_on_list","inventory_item_id":null}')),
  ('unknown_status',pg_temp.catalog_apply(pg_temp.selection()||'{"status":"guessed"}')),
  ('invalid_id',pg_temp.catalog_apply(pg_temp.selection('invalid'))),
  ('missing_key',pg_temp.catalog_apply(pg_temp.selection()-'snapshot_id')),
  ('extra_key',pg_temp.catalog_apply(pg_temp.selection()||'{"extra":true}')),
  ('null_selection',pg_temp.catalog_apply('null')),
  ('wrong_contract',pg_temp.catalog_apply(pg_temp.selection()||'{"contract":"room-catalog-v2"}')),
  ('stale',pg_temp.catalog_apply(pg_temp.selection()||jsonb_build_object('snapshot_id','sha256:'||repeat('0',64)))),
  ('underflow',pg_temp.catalog_apply(pg_temp.selection(),'{"quantity":11}')),
  ('wrong_package',pg_temp.catalog_apply(pg_temp.selection(),'{}','{"package_type":"each"}'));
update inventory_items set removed_at=now() where id=current_setting('test.catalog.item')::uuid;
insert into catalog_cases values('removed',pg_temp.catalog_apply(pg_temp.selection()));
select is(jsonb_array_length(pg_temp.catalog()->'items'),1,'removed items do not appear in the snapshot');
update inventory_items set removed_at=null,unit='case' where id=current_setting('test.catalog.item')::uuid;
insert into catalog_cases values('conflicting_unit',pg_temp.catalog_apply(pg_temp.selection()));
update inventory_items set unit='bag' where id=current_setting('test.catalog.item')::uuid;
update canonical_items set unit_of_measure='each' where id=current_setting('test.catalog.canonical')::uuid;
insert into catalog_cases values('canonical_unit',pg_temp.catalog_apply(pg_temp.selection()));
update canonical_items set unit_of_measure='bag' where id=current_setting('test.catalog.canonical')::uuid;

-- Exercise the defensive duplicate check against damaged/imported data, without
-- changing the real schema: this entire test transaction rolls back.
drop index public.inventory_items_org_canonical_room_uidx;
insert into inventory_items(organization_id,room_id,canonical_item_id,display_name,quantity_on_hand)
  values(current_setting('test.catalog.org')::uuid,current_setting('test.catalog.room')::uuid,
    current_setting('test.catalog.canonical')::uuid,'Duplicate rice',10);
insert into catalog_cases values('duplicate',pg_temp.catalog_apply(pg_temp.selection()));
delete from inventory_items where organization_id=current_setting('test.catalog.org')::uuid and display_name='Duplicate rice';
select is((select count(*)::integer from inference_results where id in(select id from catalog_cases where label<>'matched')
  and status='needs_review' and summary->>'review_reason'='semantic_policy_not_accepted'
  and pending_deltas->0->>'source_index'='0' and not(pending_deltas->0 ? 'suggested_inventory_item_id')),18,
  'foreign, stale, malformed, missing, removed, duplicate and incompatible matches remain answerable without a suggestion');
-- 20261012180000 (CAT-1): the room unit, when set, is the unit the row is counted
-- in, so a room bag over a canonical each meets a bag reading.
select is((select pending_deltas->0->>'suggested_inventory_item_id' from inference_results
    where id=(select id from catalog_cases where label='canonical_unit')),
  current_setting('test.catalog.item'),
  'a room unit set to the package suggests the row even though the shared product says each');
-- The suggestion stamp says why each choice did or did not become a one-tap
-- suggestion, and it stays in summary after the review decision clears the delta.
select is((select summary->'catalog_suggestion' from inference_results where id=(select id from catalog_cases where label='matched')),
  jsonb_build_object('suggested_inventory_item_id',current_setting('test.catalog.item'),'reason','survived'),
  'a surviving choice is stamped with the row it suggests');
select results_eq($$select cc.label,ir.summary->'catalog_suggestion'->>'reason',
    ir.summary->'catalog_suggestion'->'suggested_inventory_item_id'
  from catalog_cases cc join inference_results ir on ir.id=cc.id where cc.label<>'matched' order by cc.label collate "C"$$,
  format($$values ('canonical_unit','survived',%L::jsonb),('conflicting_unit','unit_mismatch','null'),
    ('duplicate','duplicate_active_row','null'),('extra_key','not_matched','null'),
    ('foreign','row_removed_or_other_room','null'),
    ('invalid_id','not_matched','null'),('missing_key','not_matched','null'),('not_on_list','not_matched','null'),
    ('null_selection','not_matched','null'),('other_room','row_removed_or_other_room','null'),
    ('removed','row_removed_or_other_room','null'),
    ('stale','snapshot_changed_or_truncated','null'),('uncertain','not_matched','null'),('underflow','out_of_range','null'),
    ('unknown','row_removed_or_other_room','null'),('unknown_status','not_matched','null'),('unlinked','no_canonical','null'),
    ('wrong_contract','not_matched','null'),('wrong_package','unit_mismatch','null')$$,
    to_jsonb(current_setting('test.catalog.item'))::text),
  'every choice is stamped with the first check it failed, or survived');
select is((select count(*)::integer from catalog_cases cc join inference_results ir on ir.id=cc.id
  where (select count(*) from jsonb_object_keys(ir.summary->'catalog_suggestion'))=2),20,
  'the stamp carries exactly the suggested row and the reason');
select is((select pending_deltas->0->>'quantity' from inference_results where id=(select id from catalog_cases where label='underflow')),
  '-11','withheld suggestions retain the signed observed count');
select results_eq($$select (select count(*) from canonical_items),(select count(*) from item_identifiers),
    (select count(*) from org_item_aliases)$$,$$select products,identifiers,aliases from before_catalog_counts$$,
  'the catalog branch cannot create products, identifiers or learned aliases');
select is((select count(*)::integer from inventory_changes where inference_result_id in(select id from catalog_cases)),0,
  'no new catalog result auto-applies even under an accepted legacy policy');
insert into catalog_cases values('invalid_observation',pg_temp.catalog_apply(pg_temp.selection(),'{"quantity":1.5}'));
select is((select summary->>'review_reason' from inference_results where id=(select id from catalog_cases where label='invalid_observation')),
  'semantic_evidence_invalid','the existing observation validation still runs before catalog selection');
select ok((select not(summary ? 'catalog_suggestion') from inference_results
  where id=(select id from catalog_cases where label='invalid_observation')),
  'a reading refused before the catalog branch carries no suggestion stamp');

-- Units: true synonyms fold (D2); case, pack and canonical each against another
-- package do not (D3). The room unit when set, else the canonical unit, is read
-- through the key.
create temp table unit_cases(label text primary key,id uuid);
update inventory_items set unit='Bags ' where id=current_setting('test.catalog.item')::uuid;
insert into unit_cases values('room_plural',pg_temp.catalog_apply(pg_temp.selection()));
update inventory_items set unit=null where id=current_setting('test.catalog.item')::uuid;
update canonical_items set unit_of_measure='BAGS' where id=current_setting('test.catalog.canonical')::uuid;
insert into unit_cases values('canonical_plural',pg_temp.catalog_apply(pg_temp.selection()));
update canonical_items set unit_of_measure='ea' where id=current_setting('test.catalog.canonical')::uuid;
insert into unit_cases values('canonical_ea',pg_temp.catalog_apply(pg_temp.selection(),'{}','{"package_type":"each"}'));
update inventory_items set unit=' Pcs' where id=current_setting('test.catalog.item')::uuid;
insert into unit_cases values('room_pcs',pg_temp.catalog_apply(pg_temp.selection(),'{}','{"package_type":"each"}'));
update inventory_items set unit=null where id=current_setting('test.catalog.item')::uuid;
update canonical_items set unit_of_measure='each' where id=current_setting('test.catalog.canonical')::uuid;
insert into unit_cases values('each_seen_as_bag',pg_temp.catalog_apply(pg_temp.selection()));
update canonical_items set unit_of_measure='pack' where id=current_setting('test.catalog.canonical')::uuid;
insert into unit_cases values('pack_seen_as_packet',pg_temp.catalog_apply(pg_temp.selection(),'{}','{"package_type":"packet"}'));
update canonical_items set unit_of_measure='cases' where id=current_setting('test.catalog.canonical')::uuid;
insert into unit_cases values('cases_seen_as_box',pg_temp.catalog_apply(pg_temp.selection(),'{}','{"package_type":"box"}'));
update canonical_items set unit_of_measure='bag' where id=current_setting('test.catalog.canonical')::uuid;
update inventory_items set unit='bag' where id=current_setting('test.catalog.item')::uuid;
select results_eq($$select uc.label,ir.pending_deltas->0->>'suggested_inventory_item_id',ir.summary->'catalog_suggestion'->>'reason'
  from unit_cases uc join inference_results ir on ir.id=uc.id order by uc.label collate "C"$$,
  format($$values ('canonical_ea',%1$L,'survived'),('canonical_plural',%1$L,'survived'),
    ('cases_seen_as_box',null,'unit_mismatch'),('each_seen_as_bag',null,'unit_mismatch'),
    ('pack_seen_as_packet',null,'unit_mismatch'),('room_pcs',%1$L,'survived'),('room_plural',%1$L,'survived')$$,
    current_setting('test.catalog.item')),
  'ea, pcs and plurals reach the one-tap suggestion; case, pack and canonical each against a bag do not');

-- One container class (D3d): a bottle and a jar are both one rigid container, so the
-- key folds a jar into a bottle on the reading's side as on the room's, and a jar still
-- meets a jar. The proposal keeps the reading's own word. No other package word folds.
create temp table container_cases(label text primary key,id uuid);
update inventory_items set unit=null where id=current_setting('test.catalog.item')::uuid;
update canonical_items set unit_of_measure='jar' where id=current_setting('test.catalog.canonical')::uuid;
insert into container_cases values('jar_seen_as_bottle',pg_temp.catalog_apply(pg_temp.selection(),'{}','{"package_type":"bottle"}')),
  ('jar_seen_as_jar',pg_temp.catalog_apply(pg_temp.selection(),'{}','{"package_type":"jar"}')),
  ('jar_seen_as_can',pg_temp.catalog_apply(pg_temp.selection(),'{}','{"package_type":"can"}'));
update canonical_items set unit_of_measure='bottle' where id=current_setting('test.catalog.canonical')::uuid;
insert into container_cases values('bottle_seen_as_jar',pg_temp.catalog_apply(pg_temp.selection(),'{}','{"package_type":"jar"}'));
update inventory_items set unit='Jars' where id=current_setting('test.catalog.item')::uuid;
insert into container_cases values('room_jars_canonical_bottle',pg_temp.catalog_apply(pg_temp.selection(),'{}','{"package_type":"bottle"}'));
update inventory_items set unit=null where id=current_setting('test.catalog.item')::uuid;
update canonical_items set unit_of_measure='box' where id=current_setting('test.catalog.canonical')::uuid;
insert into container_cases values('box_seen_as_carton',pg_temp.catalog_apply(pg_temp.selection(),'{}','{"package_type":"carton"}'));
update canonical_items set unit_of_measure='bag' where id=current_setting('test.catalog.canonical')::uuid;
update inventory_items set unit='bag' where id=current_setting('test.catalog.item')::uuid;
select results_eq($$select cc.label,ir.pending_deltas->0->>'suggested_inventory_item_id',
    ir.summary->'catalog_suggestion'->>'reason',ir.pending_deltas->0->>'unit_name'
  from container_cases cc join inference_results ir on ir.id=cc.id order by cc.label collate "C"$$,
  format($$values ('bottle_seen_as_jar',%1$L,'survived','jar'),('box_seen_as_carton',null,'unit_mismatch','carton'),
    ('jar_seen_as_bottle',%1$L,'survived','bottle'),('jar_seen_as_can',null,'unit_mismatch','can'),
    ('jar_seen_as_jar',%1$L,'survived','jar'),('room_jars_canonical_bottle',%1$L,'survived','bottle')$$,
    current_setting('test.catalog.item')),
  'a jar item and a bottle reading, either way round, reach the one-tap suggestion; a box is no carton, a jar no can');
select is((select count(*)::integer from container_cases cc join inference_results ir on ir.id=cc.id
  where ir.status='needs_review' and ir.summary->>'review_reason'='semantic_policy_not_accepted'
    and (ir.pending_deltas->0->>'quantity')::integer=-2),6,
  'every container reading still waits for a person with its measured take');

-- A reviewer counts the item in the camera's package ("Count it in bags") while a
-- reading recognised against the old list is still in flight. The room unit is
-- in the snapshot, so that reading is stamped as made from a changed list and
-- keeps its signed proposal for a person; the next reading is a one-tap.
update canonical_items set unit_of_measure='each' where id=current_setting('test.catalog.canonical')::uuid;
update inventory_items set unit=null where id=current_setting('test.catalog.item')::uuid;
insert into catalog_cases values('in_flight_before_unit',pg_temp.catalog_result(pg_temp.selection()));
update inventory_items set unit='bag' where id=current_setting('test.catalog.item')::uuid;
select lives_ok(format('select public.apply_inference_result(%L::uuid)',
  (select id from catalog_cases where label='in_flight_before_unit')),
  'a reading recognised before the unit change still goes through the gate');
select is((select summary->'catalog_suggestion'->>'reason' from inference_results
    where id=(select id from catalog_cases where label='in_flight_before_unit')),
  'snapshot_changed_or_truncated',
  'a room unit set to the package after recognition stamps the in-flight reading as made from a changed list');
select is((select pending_deltas from inference_results
    where id=(select id from catalog_cases where label='in_flight_before_unit') and status='needs_review'),
  jsonb_build_array(jsonb_build_object('source_index',0,'class_name','Visible brand Observed rice Brown','quantity',-2,
    'quantity_basis','package_count','unit_name','bag')),
  'the in-flight reading still waits with its signed proposal and no suggestion');
insert into catalog_cases values('after_unit',pg_temp.catalog_apply(pg_temp.selection()));
select is((select summary->'catalog_suggestion' from inference_results where id=(select id from catalog_cases where label='after_unit')),
  jsonb_build_object('suggested_inventory_item_id',current_setting('test.catalog.item'),'reason','survived'),
  'the next reading of the item, now counted in bags, is a one-tap suggestion');
update canonical_items set unit_of_measure='bag' where id=current_setting('test.catalog.canonical')::uuid;

-- A list larger than the provider budget is not a misleading partial choice.
insert into inventory_items(organization_id,room_id,display_name,quantity_on_hand)
  select current_setting('test.catalog.org')::uuid,current_setting('test.catalog.room')::uuid,'Overflow '||n,0
  from generate_series(1,99) n;
select is(pg_temp.catalog()->'truncated','true'::jsonb,'more than 100 active room rows marks the catalog incomplete');
select is(pg_temp.catalog()->'items','[]'::jsonb,'an overflowing room never exposes a partial product list');
create temp table overflow_catalog as select pg_temp.catalog() as value;
update inventory_items set display_name='Edited overflow identity' where organization_id=current_setting('test.catalog.org')::uuid
  and display_name='Overflow 99';
select isnt(pg_temp.catalog()->>'snapshot_id',(select value->>'snapshot_id' from overflow_catalog),
  'overflow snapshots still bind all identity metadata');
insert into catalog_cases values('overflow',pg_temp.catalog_apply(pg_temp.selection()));
select ok((select not(pending_deltas->0 ? 'suggested_inventory_item_id') from inference_results
  where id=(select id from catalog_cases where label='overflow')),'an overflowing room cannot produce a catalog suggestion');
select is((select summary->'catalog_suggestion'->>'reason' from inference_results
  where id=(select id from catalog_cases where label='overflow')),'snapshot_changed_or_truncated',
  'an overflowing room is stamped as a truncated catalog');
delete from inventory_items where organization_id=current_setting('test.catalog.org')::uuid
  and (display_name like 'Overflow %' or display_name='Edited overflow identity');

-- Approval, retry refusal and undo all use the existing stock writer/ledger.
select set_config('request.jwt.claim.sub',current_setting('test.catalog.owner'),true);
select lives_ok(format('select public.approve_inference_result_items(%L::uuid,%L::jsonb)',
  (select id from catalog_cases where label='matched'),jsonb_build_array(jsonb_build_object('source_index',0,
    'inventory_item_id',current_setting('test.catalog.item'),'quantity',-2))),
  'a reviewer can confirm the current room suggestion through the existing writer');
select is((select quantity_on_hand from inventory_items where id=current_setting('test.catalog.item')::uuid),8,
  'confirmation applies only the observed take');
select throws_ok(format('select public.approve_inference_result_items(%L::uuid,%L::jsonb)',
  (select id from catalog_cases where label='matched'),jsonb_build_array(jsonb_build_object('source_index',0,
    'inventory_item_id',current_setting('test.catalog.item'),'quantity',-2))),
  'P0001','conflict: result not awaiting review','a repeated approval cannot apply the take twice');
select is((select count(*)::integer from inventory_changes where inference_result_id=(select id from catalog_cases where label='matched')),1,
  'the reviewed take has exactly one ledger entry');
select lives_ok(format('select public.undo_inventory_change(%L::uuid)',
  (select id from inventory_changes where inference_result_id=(select id from catalog_cases where label='matched'))),
  'the normal activity undo reverses the reviewed take');
select is((select quantity_on_hand from inventory_items where id=current_setting('test.catalog.item')::uuid),10,
  'undo restores the original stock');

-- Aliases are learned only when a person chose or named an item (D23): a
-- one-tap confirmation of the suggested row teaches nothing, a reviewer-added
-- row still teaches nothing, and naming a different item still teaches one.
select is((select count(*)::integer from org_item_aliases
  where organization_id=current_setting('test.catalog.org')::uuid),0,
  'confirming the suggested row in one tap teaches the organization no alias');
select is((select summary->'catalog_suggestion' from inference_results where id=(select id from catalog_cases where label='matched')),
  jsonb_build_object('suggested_inventory_item_id',current_setting('test.catalog.item'),'reason','survived'),
  'the stamp outlives the approval that cleared the proposal');
do $$ declare ci uuid; i uuid; begin
  insert into canonical_items(canonical_name,vertical,category,unit_of_measure)
    values('Room beans','other','supplies','bag') returning id into ci;
  insert into inventory_items(organization_id,room_id,canonical_item_id,display_name,quantity_on_hand)
    values(current_setting('test.catalog.org')::uuid,current_setting('test.catalog.room')::uuid,ci,'Beans in room',5)
    returning id into i;
  perform set_config('test.catalog.beans',i::text,true);
  perform set_config('test.catalog.beans_canonical',ci::text,true);
end $$;
insert into catalog_cases values('one_tap_with_added_row',pg_temp.catalog_apply(pg_temp.selection())),
  ('named_other',pg_temp.catalog_apply(pg_temp.selection()));
select is((select count(*)::integer from inference_results where id in(select id from catalog_cases
  where label in ('one_tap_with_added_row','named_other'))
  and pending_deltas->0->>'suggested_inventory_item_id'=current_setting('test.catalog.item')),2,
  'both readings suggest the rice row');
select lives_ok(format('select public.approve_inference_result_items(%L::uuid,%L::jsonb)',
  (select id from catalog_cases where label='one_tap_with_added_row'),jsonb_build_array(
    jsonb_build_object('source_index',0,'inventory_item_id',upper(current_setting('test.catalog.item')),'quantity',-2),
    jsonb_build_object('source_index',null,'inventory_item_id',current_setting('test.catalog.beans'),'quantity',-1))),
  'a reviewer confirms the suggestion and adds a missed take');
select results_eq(format($$select quantity_on_hand from inventory_items where id in(%L,%L) order by display_name$$,
    current_setting('test.catalog.beans'),current_setting('test.catalog.item')),
  $$values (4),(8)$$,'both the confirmed and the added take apply');
select is((select count(*)::integer from org_item_aliases
  where organization_id=current_setting('test.catalog.org')::uuid),0,
  'neither the one-tap confirmation nor the reviewer-added row teaches an alias');
select lives_ok(format('select public.approve_inference_result_items(%L::uuid,%L::jsonb)',
  (select id from catalog_cases where label='named_other'),jsonb_build_array(
    jsonb_build_object('source_index',0,'inventory_item_id',current_setting('test.catalog.beans'),'quantity',-2))),
  'a reviewer names a different item than the suggestion');
select is((select quantity_on_hand from inventory_items where id=current_setting('test.catalog.beans')::uuid),2,
  'the named item takes the count');
select results_eq(format($$select canonical_item_id,alias,source,created_by from org_item_aliases
    where organization_id=%L::uuid$$,current_setting('test.catalog.org')),
  format($$values (%L::uuid,'Visible brand Observed rice Brown'::text,'camera_review'::text,%L::uuid)$$,
    current_setting('test.catalog.beans_canonical'),current_setting('test.catalog.owner')),
  'naming a different item teaches the camera''s label for that item, attributed to the reviewer');

-- A card already waiting is not stranded when its item's unit changes: approval
-- re-checks the room and the count, never the list the reading was made from.
update canonical_items set unit_of_measure='each' where id=current_setting('test.catalog.canonical')::uuid;
update inventory_items set unit=null where id=current_setting('test.catalog.item')::uuid;
insert into catalog_cases values('waiting_unit_mismatch',pg_temp.catalog_apply(pg_temp.selection()));
select is((select summary->'catalog_suggestion'->>'reason' from inference_results
    where id=(select id from catalog_cases where label='waiting_unit_mismatch')),
  'unit_mismatch','a bag reading of an item counted each waits as a unit mismatch');
update inventory_items set unit='bag' where id=current_setting('test.catalog.item')::uuid;
select lives_ok(format('select public.approve_inference_result_items(%L::uuid,%L::jsonb)',
  (select id from catalog_cases where label='waiting_unit_mismatch'),jsonb_build_array(jsonb_build_object('source_index',0,
    'inventory_item_id',current_setting('test.catalog.item'),'quantity',-2))),
  'a waiting unit-mismatch card is still approvable after its item is counted in the package');
select is((select quantity_on_hand from inventory_items where id=current_setting('test.catalog.item')::uuid),6,
  'that approval applies the reviewed take once');

select * from finish();
rollback;
