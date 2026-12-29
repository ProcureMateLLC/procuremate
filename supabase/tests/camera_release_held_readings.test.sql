\i supabase/tests/setup.sql
begin;
select no_plan();

-- Autonomous mode, part A2 (20261023060000): readings held only by order or stock
-- are released once the reading in front of them is answered; an Undo no longer
-- supersedes waiting readings; one private halt stops every automatic write.
do $$
declare o uuid; u uuid; a uuid; c uuid; r uuid; l uuid; ci uuid; i uuid; box jsonb;
begin
  perform set_config('request.jwt.claim.role','service_role',true);
  select org_id,user_id into o,u from test_make_camera_org('camera_release_held');
  insert into locations(organization_id,name) values(o,'Building') returning id into l;
  insert into rooms(organization_id,location_id,name) values(o,l,'Pantry') returning id into r;
  insert into agents(organization_id,name,token_hash,status)
    values(o,'Desktop','release-held-test-token','online') returning id into a;
  insert into cameras(organization_id,label,connection_type,status,agent_ref,room_id,needs_credentials,
    frame_egress_acknowledged_at,frame_egress_acknowledged_by)
    values(o,'Pantry','rtsp','active',a,r,false,now(),u) returning id into c;
  box := '{"x":0.1,"y":0.1,"width":0.7,"height":0.8}';
  insert into zones(organization_id,camera_id,label,bounding_box) values(o,c,'Inventory area',box);
  insert into canonical_items(canonical_name,vertical,category,unit_of_measure)
    values('Acme Water','other','supplies','bottle') returning id into ci;
  insert into inventory_items(organization_id,room_id,canonical_item_id,display_name,brand,unit,quantity_on_hand,created_at)
    values(o,r,ci,'Acme Water','Acme','each',1,now()-interval '1 day') returning id into i;
  perform set_config('test.auto.org',o::text,true);
  perform set_config('test.auto.owner',u::text,true);
  perform set_config('test.auto.agent',a::text,true);
  perform set_config('test.auto.camera',c::text,true);
  perform set_config('test.auto.room',r::text,true);
  perform set_config('test.auto.item',i::text,true);
end $$;

-- The reading the current Helper and route write for one counted take or return.
create function pg_temp.auto_result(p_direction text,p_qty integer,p_before integer,p_after integer,
  p_counted boolean default true,p_time timestamptz default clock_timestamp()) returns uuid
language plpgsql as $$
declare r uuid := current_setting('test.auto.room')::uuid; c uuid := current_setting('test.auto.camera')::uuid;
  b jsonb; result_id uuid; s jsonb; catalog jsonb;
begin
  perform set_config('request.jwt.claim.role','service_role',true);
  perform set_config('request.jwt.claim.sub','',true);
  perform set_config('request.jwt.claims','{"role":"service_role"}',true);
  select bounding_box into b from zones where camera_id=c and label='Inventory area' limit 1;
  catalog := camera_attribution.room_product_catalog(current_setting('test.auto.org')::uuid,r);
  s := jsonb_build_object('contract','semantic-v1','event_type','product_change',
    'semantic',jsonb_build_object('product',jsonb_build_object('name','Water','brand','Acme','variant','',
      'size','','package_type','bottle'),'quantity',p_qty,'quantity_basis','package_count','direction',p_direction,
      'model_id','sha256:'||repeat('d',64),'policy_id','sha256:'||repeat('e',64)),
    'catalog_selection',jsonb_build_object('contract','room-catalog-v1',
      'snapshot_id',catalog->>'snapshot_id','status','matched','inventory_item_id',current_setting('test.auto.item')),
    'observed_label',jsonb_build_object('visible_text','Acme Water','identity_readable',true));
  if p_counted then
    s := s || jsonb_build_object('quantity_evidence',jsonb_build_object('kind','individual',
      'packages_moved',p_qty,'units_per_package',1,'label_text','','before',p_before,'after',p_after));
  end if;
  insert into inference_results(organization_id,camera_id,agent_ref,source_room_id,captured_at,created_at,
    agent_request_id,summary,deltas,status,monitoring_config_revision,source_monitoring_box)
    values(current_setting('test.auto.org')::uuid,c,current_setting('test.auto.agent')::uuid,r,p_time,p_time,
      gen_random_uuid()::text,s,jsonb_build_array(jsonb_build_object('class_name','Acme Water',
        'quantity',case when p_direction='taken' then -p_qty else p_qty end,'quantity_basis','package_count','unit_name','bottle')),
      'pending',public.camera_monitoring_config_revision(r,b),b) returning id into result_id;
  perform public.apply_inference_result(result_id);
  return result_id;
end $$;

create temp table held_cases(label text primary key,id uuid);
grant select on held_cases to authenticated;

create function pg_temp.on_hand() returns integer language sql as $$
  select quantity_on_hand from inventory_items where id=current_setting('test.auto.item')::uuid $$;
create function pg_temp.reason(p_result uuid) returns text language sql as $$
  select status||':'||coalesce(summary->>'review_reason','') from inference_results where id=p_result $$;
-- A person's "Nothing changed" on a reading.
create function pg_temp.dismiss(p_label text) returns void language sql as $$
  update inference_results set status='rejected',pending_deltas=null
   where id=(select id from held_cases where label=p_label) $$;
create function pg_temp.release() returns integer language plpgsql as $$
begin
  perform set_config('request.jwt.claim.role','service_role',true);
  return public.release_held_camera_readings(current_setting('test.auto.org')::uuid,
    current_setting('test.auto.item')::uuid);
end $$;
create function pg_temp.id(p_label text) returns uuid language sql as $$
  select id from held_cases where label=p_label $$;

-- ── Who may call it ────────────────────────────────────────────────────────
select ok(not has_function_privilege('anon','public.release_held_camera_readings(uuid,uuid)','execute'),
  'anon cannot release readings');
select ok(not has_function_privilege('authenticated','public.release_held_camera_readings(uuid,uuid)','execute'),
  'nor can a signed-in person: only the server releases');
select ok(has_function_privilege('service_role','public.release_held_camera_readings(uuid,uuid)','execute'),
  'the service role can');
select ok(not has_table_privilege('authenticated','camera_attribution.autonomy_halt','select'),
  'the halt is private');
select ok(not has_table_privilege('service_role','camera_attribution.autonomy_halt','update'),
  'not even the service role can set it: only the database owner');

-- With the switch off nothing is released.
insert into held_cases values('off-earlier',pg_temp.auto_result('taken',1,null,null,false));
select is(pg_temp.release(),0,'with automatic writes off, release does nothing');
select pg_temp.dismiss('off-earlier');

select test_set_auth_uid(current_setting('test.auto.owner')::uuid);
select is((select (public.set_camera_autonomous_mode(true))->>'enabled'),'true','the owner turns autonomous mode on');
reset role;

-- ── A held reading is released once the one in front of it is answered ──
insert into held_cases values('earlier',pg_temp.auto_result('taken',1,null,null,false));
insert into held_cases values('held',pg_temp.auto_result('taken',1,1,0));
select is(pg_temp.reason(pg_temp.id('held')),'needs_review:earlier_movement_unresolved',
  'a clear take waits behind an earlier unanswered reading');
select is(pg_temp.release(),0,'while that reading waits, nothing is released');
select pg_temp.dismiss('earlier');
select is(pg_temp.release(),1,'once it is answered, the held take is released');
select is(pg_temp.reason(pg_temp.id('held')),'approved:','and applied by the unchanged gate');
select is(pg_temp.on_hand(),0,'the count moves once');
select is(pg_temp.release(),0,'releasing again changes nothing');

-- ── Strict order: release stops at the first reading that waits again ────
insert into held_cases values('e2',pg_temp.auto_result('taken',1,null,null,false));
insert into held_cases values('h1',pg_temp.auto_result('added',1,5,6));
insert into held_cases values('h2',pg_temp.auto_result('added',1,0,1));
select is(pg_temp.reason(pg_temp.id('h2')),'needs_review:earlier_movement_unresolved','a second reading waits behind both');
select pg_temp.dismiss('e2');
select is(pg_temp.release(),0,'the first held reading waits again, so nothing after it moves');
select is(pg_temp.reason(pg_temp.id('h1')),'needs_review:quantity_state_conflict','it waits for its own reason now');
select is(pg_temp.reason(pg_temp.id('h2')),'needs_review:earlier_movement_unresolved','the later one keeps its place');
select is(pg_temp.on_hand(),0,'and the count is untouched');
select pg_temp.dismiss('h1');
select is(pg_temp.release(),1,'answering that one releases the next');
select is(pg_temp.on_hand(),1,'which applies in order');

-- ── A stock hold is never released: a duplicate must not apply by chance ──
-- A duplicate of an applied take parks on its stale before count; a delivery then
-- brings the record back to that number.
select public.apply_inventory_change(current_setting('test.auto.org')::uuid,current_setting('test.auto.item')::uuid,
  2,'vendor_delivery',null::uuid,'{"kind":"invoice"}',current_setting('test.auto.owner')::uuid);
insert into held_cases values('twin',pg_temp.auto_result('taken',1,3,2));
insert into held_cases values('dup',pg_temp.auto_result('taken',1,3,2));
select is(pg_temp.on_hand(),2,'the first take applies');
select is(pg_temp.reason(pg_temp.id('dup')),'needs_review:quantity_state_conflict',
  'its duplicate waits on a before count that no longer matches');
select public.apply_inventory_change(current_setting('test.auto.org')::uuid,current_setting('test.auto.item')::uuid,
  1,'vendor_delivery',null::uuid,'{"kind":"invoice"}',current_setting('test.auto.owner')::uuid);
select is(pg_temp.on_hand(),3,'a delivery brings the record back to the duplicate''s before count');
select is(pg_temp.release(),0,'the duplicate is not released');
select is(pg_temp.reason(pg_temp.id('dup')),'needs_review:quantity_state_conflict','it stays with a person');
select is(pg_temp.on_hand(),3,'and the take is not applied twice');
select pg_temp.dismiss('dup');

-- The same with an Undo of the twin: the Undo must stick.
insert into held_cases values('twin2',pg_temp.auto_result('taken',1,3,2));
insert into held_cases values('dup2',pg_temp.auto_result('taken',1,3,2));
select is(pg_temp.reason(pg_temp.id('dup2')),'needs_review:quantity_state_conflict','a second duplicate waits');
select test_set_auth_uid(current_setting('test.auto.owner')::uuid);
select ok((select public.undo_inventory_change((select id from inventory_changes
  where inference_result_id=pg_temp.id('twin2')))) is not null,'a person undoes the take');
reset role;
select is(pg_temp.on_hand(),3,'the undo restores the count');
select is(pg_temp.release(),0,'the duplicate is not released after the undo');
select is(pg_temp.on_hand(),3,'so the undo sticks');
select pg_temp.dismiss('dup2');
select public.apply_inventory_change(current_setting('test.auto.org')::uuid,current_setting('test.auto.item')::uuid,
  -2,'waste',null::uuid,'{"kind":"user_stated"}',current_setting('test.auto.owner')::uuid);
select is(pg_temp.on_hand(),1,'back to one for the cases below');

-- ── A gate that raises leaves the reading in review, never pending ──────
insert into held_cases values('e3',pg_temp.auto_result('taken',1,null,null,false));
insert into held_cases values('h3',pg_temp.auto_result('taken',1,1,0));
select pg_temp.dismiss('e3');
select set_config('test.auto.boom',pg_temp.id('h3')::text,true);
create function pg_temp.boom() returns trigger language plpgsql as $$
begin
  if new.id::text=current_setting('test.auto.boom',true) and new.status='approved' then
    raise exception 'test: gate failure';
  end if;
  return new;
end $$;
create trigger release_held_boom before update on inference_results
  for each row execute function pg_temp.boom();
select is(pg_temp.release(),0,'a gate failure releases nothing');
select is(pg_temp.reason(pg_temp.id('h3')),'needs_review:earlier_movement_unresolved',
  'the reading stays in review with its reason, not stranded as pending');
select is(pg_temp.on_hand(),1,'and the count is untouched');
drop trigger release_held_boom on inference_results;
select is(pg_temp.release(),1,'once the failure is gone it releases');
select is(pg_temp.on_hand(),0,'and applies');

-- ── An Undo is relative: it no longer supersedes waiting readings ───────
insert into held_cases values('r1',pg_temp.auto_result('added',1,0,1));
select is(pg_temp.on_hand(),1,'a clear return applies');
select set_config('test.auto.mid',clock_timestamp()::text,true);
select test_set_auth_uid(current_setting('test.auto.owner')::uuid);
select ok((select public.undo_inventory_change((select id from inventory_changes
  where inference_result_id=pg_temp.id('r1')))) is not null,'a person undoes it');
reset role;
-- now() is the test's start: stamp the undo after the reading below was seen.
update inventory_changes set created_at=clock_timestamp()
 where undo_of_change_id=(select id from inventory_changes where inference_result_id=pg_temp.id('r1'));
select is(pg_temp.on_hand(),0,'the undo takes it back');
insert into held_cases values('r2',pg_temp.auto_result('added',1,0,1,true,current_setting('test.auto.mid')::timestamptz));
select is(pg_temp.reason(pg_temp.id('r2')),'approved:',
  'a reading seen before the undo still applies: the undo reversed one change, it counted nothing');
select is(pg_temp.on_hand(),1,'and moves the count');

-- A manual count is still a new baseline.
select set_config('test.auto.before_count',clock_timestamp()::text,true);
select set_config('test.auto.count_change',(public.apply_inventory_change(current_setting('test.auto.org')::uuid,
  current_setting('test.auto.item')::uuid,4,'manual',null::uuid,'{"kind":"user_stated"}',
  current_setting('test.auto.owner')::uuid))::text,true);
update inventory_changes set created_at=clock_timestamp() where id=current_setting('test.auto.count_change')::uuid;
insert into held_cases values('r3',pg_temp.auto_result('added',1,1,2,true,current_setting('test.auto.before_count')::timestamptz));
select is(pg_temp.reason(pg_temp.id('r3')),'needs_review:stock_changed_after_observation',
  'a reading seen before a person''s count still waits');

-- ── The halt stops every automatic write ──────────────────────────────────
update camera_attribution.autonomy_halt set halted=true,reason='test brake',updated_at=now();
insert into held_cases values('halted',pg_temp.auto_result('taken',1,5,4));
select is(pg_temp.reason(pg_temp.id('halted')),'needs_review:semantic_policy_not_accepted',
  'with the halt set a clear take waits for a person');
select is(pg_temp.on_hand(),5,'and writes nothing');
select is(pg_temp.release(),0,'and nothing is released');
update camera_attribution.autonomy_halt set halted=false,reason=null,updated_at=now();
select pg_temp.dismiss('halted');
select pg_temp.dismiss('r3');
insert into held_cases values('resumed',pg_temp.auto_result('taken',1,5,4));
select is(pg_temp.on_hand(),4,'clearing the halt lets clear changes write again');

-- ── Autonomous mode over a stored exact policy (20261023020000) ───────────
select test_set_auth_uid(current_setting('test.auto.owner')::uuid);
select is((select (public.set_camera_autonomous_mode(false))->>'enabled'),'false','the owner turns it off');
reset role;
insert into org_settings(organization_id,key,value) values
  (current_setting('test.auto.org')::uuid,'vision.semantic_accepted_policy',
    jsonb_build_object('model_id','sha256:'||repeat('a',64),'policy_id','sha256:'||repeat('b',64),
      'evaluation_receipt_sha256',repeat('c',64)))
  on conflict(organization_id,key) do update set value=excluded.value;
select test_set_auth_uid(current_setting('test.auto.owner')::uuid);
select is((select (public.set_camera_autonomous_mode(true))->>'enabled'),'true',
  'and on again over an exact policy for another reader');
reset role;
select ok((select value ? 'exact_policy' from org_settings where organization_id=current_setting('test.auto.org')::uuid
  and key='vision.semantic_accepted_policy'),'the exact policy rides inside the autonomous record');
insert into held_cases values('over-exact',pg_temp.auto_result('taken',1,4,3));
select is(pg_temp.reason(pg_temp.id('over-exact')),'approved:',
  'a clear counted reading still applies under autonomous mode');
select is((select summary->'receipt'->>'acceptance' from inference_results where id=pg_temp.id('over-exact')),
  'autonomous','and is stamped autonomous, not as the exact policy');
select is(pg_temp.on_hand(),3,'the count moves once');

select * from finish();
rollback;
