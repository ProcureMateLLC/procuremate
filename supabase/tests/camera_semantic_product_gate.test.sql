\i supabase/tests/setup.sql
begin;
select no_plan();

do $$
declare o uuid; u uuid; a uuid; c uuid; r uuid; l uuid;
begin
  perform set_config('request.jwt.claim.role','service_role',true);
  select org_id, user_id into o, u from test_make_camera_org('semantic_camera_gate');
  insert into locations (organization_id,name) values(o,'Building') returning id into l;
  insert into agents (organization_id,name,token_hash,status) values(o,'Desktop','semantic-test-token','online') returning id into a;
  insert into cameras (organization_id,label,connection_type,status,agent_ref,needs_credentials,
    frame_egress_acknowledged_at,frame_egress_acknowledged_by)
    values(o,'Pantry','rtsp','active',a,false,now(),u) returning id into c;
  insert into rooms (organization_id, location_id, name) values
    (o, l, 'room1') returning id into r;
  update public.cameras set room_id=r where id=c;
  insert into zones (organization_id,camera_id,label,bounding_box)
    values(o,c,'Inventory area','{"x":0.1,"y":0.1,"width":0.7,"height":0.8}');
  insert into org_settings (organization_id,key,value) values
    (o,'vision.auto_apply_enabled','true'),
    (o,'vision.semantic_accepted_policy',jsonb_build_object('model_id','sha256:'||repeat('a',64),
      'policy_id','sha256:'||repeat('b',64),'evaluation_receipt_sha256',repeat('c',64)))
    on conflict (organization_id,key) do update set value=excluded.value;
  perform set_config('test.semantic.org',o::text,true);
  perform set_config('test.semantic.owner',u::text,true);
  perform set_config('test.semantic.agent',a::text,true);
  perform set_config('test.semantic.camera',c::text,true);
  perform set_config('test.semantic.room',r::text,true);
  perform set_config('request.jwt.claim.role','service_role',true);
end $$;

create function public.test_semantic_result(p_event jsonb default '{}', p_product jsonb default '{}')
returns uuid language plpgsql as $$
declare o uuid := current_setting('test.semantic.org')::uuid;
  c uuid := current_setting('test.semantic.camera')::uuid;
  r uuid := current_setting('test.semantic.room')::uuid;
  b jsonb; result_id uuid;
begin
  select bounding_box into b from zones where camera_id=c and label='Inventory area' order by created_at,id limit 1;
  insert into inference_results (organization_id,camera_id,agent_ref,source_room_id,captured_at,
    agent_request_id,summary,deltas,status,monitoring_config_revision,source_monitoring_box)
  values(o,c,current_setting('test.semantic.agent')::uuid,r,now(),gen_random_uuid()::text,
    jsonb_build_object('contract','semantic-v1','event_type','product_change','semantic',
      jsonb_build_object('product',jsonb_build_object('name','Rice','brand','Acme','variant','Brown','size','1 kg','package_type','bag')||p_product,
        'quantity',3,'quantity_basis','package_count','direction','added',
        'model_id','sha256:'||repeat('a',64),'policy_id','sha256:'||repeat('b',64))||p_event),
    '[{"class_name":"Acme Rice Brown 1 kg","quantity":3,"quantity_basis":"package_count"}]',
    'pending',public.camera_monitoring_config_revision(r,b),b) returning id into result_id;
  return result_id;
end $$;
create function public.test_semantic_apply(p_event jsonb default '{}', p_product jsonb default '{}')
returns uuid language plpgsql as $$
declare r uuid := public.test_semantic_result(p_event,p_product);
begin perform public.apply_inference_result(r); return r; end $$;

create temp table semantic_cases (label text primary key,id uuid);
-- Model confidence and an accepted policy cannot establish a new identity.
create temp table unseen_catalog_before as select count(*) as products from canonical_items;
insert into semantic_cases values ('unseen',test_semantic_apply()),
  ('wrong_label',test_semantic_apply('{}','{"name":"Wrong label"}')),
  ('wrong_size',test_semantic_apply('{}','{"size":"50 kg"}')),
  ('wrong_variant',test_semantic_apply('{}','{"variant":"Invented"}'));
select is((select count(*)::integer from inference_results where id in
  (select id from semantic_cases) and status='needs_review'
  and summary->>'review_reason'='product_identity_unreviewed'),4,
  'unseen names, sizes and variants need reviewed identity despite an accepted policy');
select is((select count(*) from canonical_items),(select products from unseen_catalog_before),
  'unseen camera labels create no canonical product');
select is((select count(*)::integer from inventory_items where organization_id=current_setting('test.semantic.org')::uuid),0,
  'unseen camera labels create no room stock row');
select is((select count(*)::integer from item_identifiers where organization_id=current_setting('test.semantic.org')::uuid),0,
  'unseen camera labels establish no learned identifier');
select is((select count(*)::integer from inventory_changes where inference_result_id in(select id from semantic_cases)),0,
  'unreviewed identities create no ledger changes');
select public.apply_inference_result((select id from semantic_cases where label='unseen'));
select is((select pending_deltas->0->>'quantity' from inference_results where id=(select id from semantic_cases where label='unseen')),
  '3','redelivery preserves one reviewable package-count proposal');

-- A person has already established this exact product and counting unit.
do $$ declare c uuid; begin
  insert into canonical_items(canonical_name,vertical,category,unit_of_measure)
    values('Acme Rice Brown 1 kg','other','supplies','bag') returning id into c;
  insert into inventory_items(organization_id,room_id,canonical_item_id,display_name,quantity_on_hand)
    values(current_setting('test.semantic.org')::uuid,current_setting('test.semantic.room')::uuid,c,'Acme Rice Brown 1 kg',0);
end $$;
insert into semantic_cases values ('first',test_semantic_apply());
select is((select status from inference_results where id=(select id from semantic_cases where label='first')),
  'approved','an exact established room product is approved atomically');
select is((select quantity_on_hand from inventory_items where organization_id=current_setting('test.semantic.org')::uuid),3,
  'three visible packages update established stock to three');
select is((select ci.unit_of_measure from canonical_items ci join inventory_items ii on ii.canonical_item_id=ci.id
  where ii.organization_id=current_setting('test.semantic.org')::uuid),'bag','package unit is preserved');
select is((select count(*)::integer from inventory_changes where inference_result_id=(select id from semantic_cases where label='first')),1,
  'Activity contains one movement linked to the result');
select ok((select summary->'receipt'->>'change_id' is not null from inference_results
  where id=(select id from semantic_cases where label='first')),'durable receipt contains the actual ledger change');
select public.apply_inference_result((select id from semantic_cases where label='first'));
select is((select quantity_on_hand from inventory_items where organization_id=current_setting('test.semantic.org')::uuid),3,
  'replaying the same event does not increment stock');
insert into semantic_cases values ('second',test_semantic_apply('{"quantity":2}'));
select is((select count(*)::integer from inventory_items where organization_id=current_setting('test.semantic.org')::uuid),1,
  'a second addition reuses the same product and room row');
select is((select quantity_on_hand from inventory_items where organization_id=current_setting('test.semantic.org')::uuid),5,
  'different events each contribute their measured quantity');
insert into semantic_cases values ('take',test_semantic_apply('{"quantity":2,"direction":"taken"}'));
select is((select quantity_on_hand from inventory_items where organization_id=current_setting('test.semantic.org')::uuid),3,
  'measured removal subtracts two packages');
insert into semantic_cases values ('underflow',test_semantic_apply('{"quantity":4,"direction":"taken"}'));
select is((select summary->>'review_reason' from inference_results where id=(select id from semantic_cases where label='underflow')),
  'quantity_out_of_range','removal cannot exceed established stock');
insert into semantic_cases values ('unknown_take',test_semantic_apply('{"direction":"taken"}','{"name":"Coffee"}'));
select is((select summary->>'review_reason' from inference_results where id=(select id from semantic_cases where label='unknown_take')),
  'starting_stock_unknown','untracked removal cannot invent a starting count');
select is((select count(*)::integer from canonical_items where canonical_name='Acme Coffee Brown 1 kg'),0,
  'untracked removal creates no orphan product');

update org_settings set value='false' where organization_id=current_setting('test.semantic.org')::uuid and key='vision.auto_apply_enabled';
insert into semantic_cases values ('off',test_semantic_apply());
update org_settings set value='true' where organization_id=current_setting('test.semantic.org')::uuid and key='vision.auto_apply_enabled';
insert into semantic_cases values ('model',test_semantic_apply(jsonb_build_object('model_id','sha256:'||repeat('d',64))));
insert into semantic_cases values ('policy',test_semantic_apply(jsonb_build_object('policy_id','sha256:'||repeat('d',64))));
select is((select count(*)::integer from inference_results where id in(select id from semantic_cases where label in ('off','model','policy'))
  and status='needs_review'),3,'opt-out and unaccepted model/policy cannot write');
insert into semantic_cases values ('fraction',test_semantic_apply('{"quantity":1.5}')),
  ('string',test_semantic_apply('{"quantity":"2"}')),('null_direction',test_semantic_apply('{"direction":null}')),
  ('basis',test_semantic_apply('{"quantity_basis":"base_units"}')),('size',test_semantic_apply('{}','{"size":""}'));
select is((select count(*)::integer from inference_results where id in(select id from semantic_cases
  where label in ('fraction','string','null_direction','basis','size')) and status='needs_review'),5,
  'SQL independently refuses malformed quantities, direction, units and identity');

update canonical_items set unit_of_measure='each' where id in(select canonical_item_id from inventory_items
  where organization_id=current_setting('test.semantic.org')::uuid);
insert into semantic_cases values ('units',test_semantic_apply());
select is((select summary->>'review_reason' from inference_results where id=(select id from semantic_cases where label='units')),
  'package_unit_incompatible','bag counts cannot silently become individual units');
-- The automatic branch compares units exactly as before (D3c): a plural is not
-- folded here, even though a person is offered it as a suggestion below.
update canonical_items set unit_of_measure='Bags' where id in(select canonical_item_id from inventory_items
  where organization_id=current_setting('test.semantic.org')::uuid);
insert into semantic_cases values ('units_plural',test_semantic_apply());
select is((select summary->>'review_reason' from inference_results where id=(select id from semantic_cases where label='units_plural')),
  'package_unit_incompatible','an automatic write still refuses a canonical unit spelled as a plural');
select is((select count(*)::integer from inventory_changes where inference_result_id=(select id from semantic_cases where label='units_plural')),0,
  'the refused automatic write changes no count');
-- Nor does it key a jar as a bottle: the container class (D3d) is for suggestions only.
update canonical_items set unit_of_measure='jar' where id in(select canonical_item_id from inventory_items
  where organization_id=current_setting('test.semantic.org')::uuid);
insert into semantic_cases values ('units_container',test_semantic_apply('{}','{"package_type":"bottle"}'));
select is((select summary->>'review_reason' from inference_results where id=(select id from semantic_cases where label='units_container')),
  'package_unit_incompatible','an automatic write still refuses a jar item read as a bottle');
select is((select count(*)::integer from inventory_changes where inference_result_id=(select id from semantic_cases where label='units_container')),0,
  'the refused container write changes no count');
update canonical_items set unit_of_measure='bag' where id in(select canonical_item_id from inventory_items
  where organization_id=current_setting('test.semantic.org')::uuid);

insert into semantic_cases values ('area',test_semantic_result());
update zones set bounding_box='{"x":0.2,"y":0.1,"width":0.7,"height":0.8}' where camera_id=current_setting('test.semantic.camera')::uuid;
select public.apply_inference_result((select id from semantic_cases where label='area'));
select is((select status from inference_results where id=(select id from semantic_cases where label='area')),
  'needs_review','area changed between HTTP preflight and gate cannot apply');
insert into semantic_cases values ('room',test_semantic_result());
update public.cameras set room_id=null where room_id=current_setting('test.semantic.room')::uuid;
select public.apply_inference_result((select id from semantic_cases where label='room'));
select is((select status from inference_results where id=(select id from semantic_cases where label='room')),
  'needs_review','camera reassignment cannot apply to the old room');
update public.cameras set room_id=current_setting('test.semantic.room')::uuid where id=current_setting('test.semantic.camera')::uuid;
insert into semantic_cases values ('revoked',test_semantic_result());
update agents set status='revoked' where id=current_setting('test.semantic.agent')::uuid;
select public.apply_inference_result((select id from semantic_cases where label='revoked'));
select is((select status from inference_results where id=(select id from semantic_cases where label='revoked')),
  'needs_review','revocation between HTTP preflight and gate cannot apply');
update agents set status='online' where id=current_setting('test.semantic.agent')::uuid;

-- A ledger failure leaves existing stock and the event unchanged and retryable.
create function public.test_semantic_ledger_failure() returns trigger language plpgsql as $$
begin
  if new.notes::jsonb->>'kind'='semantic_camera_verified' then raise exception 'test ledger failure'; end if;
  return new;
end $$;
create trigger test_semantic_failure before insert on inventory_changes for each row execute function public.test_semantic_ledger_failure();
select set_config('test.semantic.before_failure',(select quantity_on_hand::text from inventory_items
  where organization_id=current_setting('test.semantic.org')::uuid),true);
insert into semantic_cases values ('failure',test_semantic_result());
select throws_ok(format('select public.apply_inference_result(%L::uuid)',(select id from semantic_cases where label='failure')),
  'P0001','test ledger failure','failure propagates instead of partly applying stock');
select is((select quantity_on_hand::text from inventory_items where organization_id=current_setting('test.semantic.org')::uuid),
  current_setting('test.semantic.before_failure'),'failed addition preserves the established count');
select is((select count(*)::integer from item_identifiers where organization_id=current_setting('test.semantic.org')::uuid),1,
  'failed addition leaves no extra identity binding');
select is((select status from inference_results where id=(select id from semantic_cases where label='failure')),
  'pending','failed gate remains retryable');
drop trigger test_semantic_failure on inventory_changes;
select public.apply_inference_result((select id from semantic_cases where label='failure'));
select is((select status from inference_results where id=(select id from semantic_cases where label='failure')),
  'approved','retry after a ledger outage completes normally');

-- A foreign tenant identity/alias never resolves the local product.
do $$ declare o uuid; u uuid; c uuid; begin
  select org_id,user_id into o,u from test_make_camera_org('semantic_other_tenant');
  insert into canonical_items(canonical_name,vertical,category,unit_of_measure)
    values('Private other tenant product','other','supplies','bag') returning id into c;
  insert into org_item_aliases(organization_id,canonical_item_id,alias,source)
    values(o,c,'Acme Tea Brown 1 kg','manual');
  perform set_config('test.semantic.other',o::text,true);
  perform set_config('test.semantic.foreign_product',c::text,true);
end $$;
insert into semantic_cases values ('foreign_alias',test_semantic_apply('{}','{"name":"Tea"}'));
select is((select summary->>'review_reason' from inference_results where id=(select id from semantic_cases where label='foreign_alias')),
  'product_identity_unreviewed','other tenant alias cannot establish a local product');
insert into semantic_cases values ('foreign_room',test_semantic_result());
update inference_results set organization_id=current_setting('test.semantic.other')::uuid where id=(select id from semantic_cases where label='foreign_room');
select public.apply_inference_result((select id from semantic_cases where label='foreign_room'));
select is((select status from inference_results where id=(select id from semantic_cases where label='foreign_room')),
  'needs_review','forged tenant/camera combination cannot write');

select ok(not has_function_privilege('authenticated','public.apply_inference_result(uuid)','EXECUTE'),
  'members cannot invoke the automatic gate directly');
select ok(not has_function_privilege('service_role','public.apply_semantic_camera_result(uuid)','EXECUTE'),
  'even service callers cannot skip target validation');
select ok(not has_function_privilege('anon','public.apply_semantic_camera_result(uuid)','EXECUTE'),
  'private semantic implementation is not publicly callable');

-- Activity uses the normal ledger and normal single-use undo.
do $$ declare c uuid; begin
  insert into canonical_items(canonical_name,vertical,category,unit_of_measure)
    values('Pasta','other','supplies','bag') returning id into c;
  insert into inventory_items(organization_id,room_id,canonical_item_id,display_name,quantity_on_hand)
    values(current_setting('test.semantic.org')::uuid,current_setting('test.semantic.room')::uuid,c,'Pasta',2);
end $$;
insert into semantic_cases values ('generic',test_semantic_apply('{}','{"name":"Pasta"}'));
select is((select summary->>'review_reason' from inference_results where id=(select id from semantic_cases where label='generic')),
  'product_identity_ambiguous','a generic existing product blocks a guessed duplicate');

insert into org_item_aliases(organization_id,canonical_item_id,alias,source)
  select current_setting('test.semantic.org')::uuid,(summary->'receipt'->>'canonical_item_id')::uuid,'Acme Alias Brown 1 kg','manual'
  from inference_results where id=(select id from semantic_cases where label='first');
insert into semantic_cases values ('alias',test_semantic_apply('{}','{"name":"Alias"}'));
select is((select summary->'receipt'->>'canonical_item_id' from inference_results where id=(select id from semantic_cases where label='alias')),
  (select summary->'receipt'->>'canonical_item_id' from inference_results where id=(select id from semantic_cases where label='first')),
  'an exact approved alias resolves within the tenant');

-- Knowing a product elsewhere in the organization does not establish this room.
do $$ declare other_room uuid; c uuid; begin
  insert into rooms(organization_id,location_id,name)
    select organization_id,location_id,'Other room' from rooms
      where id=current_setting('test.semantic.room')::uuid returning id into other_room;
  insert into canonical_items(canonical_name,vertical,category,unit_of_measure)
    values('Acme Elsewhere Brown 1 kg','other','supplies','bag') returning id into c;
  insert into inventory_items(organization_id,room_id,canonical_item_id,display_name,quantity_on_hand)
    values(current_setting('test.semantic.org')::uuid,other_room,c,'Acme Elsewhere Brown 1 kg',4);
  perform set_config('test.semantic.other_room_product',c::text,true);
end $$;
insert into semantic_cases values ('other_room_add',test_semantic_apply('{}','{"name":"Elsewhere"}'));
select is((select summary->>'review_reason' from inference_results where id=(select id from semantic_cases where label='other_room_add')),
  'product_identity_unreviewed','a new room placement needs review even for a known organization product');
select is((select count(*)::integer from inventory_items where room_id=current_setting('test.semantic.room')::uuid
  and canonical_item_id=current_setting('test.semantic.other_room_product')::uuid),0,
  'the automatic gate creates no new room row for an established organization product');
select is((select quantity_on_hand from inventory_items where canonical_item_id=current_setting('test.semantic.other_room_product')::uuid),4,
  'another room retains its stock');

-- A size the camera could not read (measured 2026-09-18: ~3 mm print, illegible at
-- camera distance). Such a reading may recognise a stocked product, never mint one.
insert into semantic_cases values ('no_size_new',test_semantic_apply('{}','{"name":"Barley","size":""}'));
select is((select summary->>'review_reason' from inference_results where id=(select id from semantic_cases where label='no_size_new')),
  'product_size_unreadable','a reading with no size cannot create a product');
select is((select status from inference_results where id=(select id from semantic_cases where label='no_size_new')),
  'needs_review','a reading with no size and no match is left for review');
select is((select count(*)::integer from canonical_items where canonical_name='Acme Barley Brown'),0,
  'an unreadable size creates no catalog entry');
insert into org_item_aliases(organization_id,canonical_item_id,alias,source)
  select current_setting('test.semantic.org')::uuid,(summary->'receipt'->>'canonical_item_id')::uuid,'Acme Rice Brown','manual'
  from inference_results where id=(select id from semantic_cases where label='first');
insert into semantic_cases values ('no_size_known',test_semantic_apply('{"quantity":1}','{"size":""}'));
select is((select status from inference_results where id=(select id from semantic_cases where label='no_size_known')),
  'approved','a reading with no size still updates a product the organization already stocks');
select is((select summary->'receipt'->>'canonical_item_id' from inference_results where id=(select id from semantic_cases where label='no_size_known')),
  (select summary->'receipt'->>'canonical_item_id' from inference_results where id=(select id from semantic_cases where label='first')),
  'the size-less reading resolved to the aliased product, not a new one');

do $$ declare old_product uuid; target uuid; begin
  select (summary->'receipt'->>'canonical_item_id')::uuid into target from inference_results where id=(select id from semantic_cases where label='first');
  insert into canonical_items(canonical_name,vertical,category,unit_of_measure) values('Merged old product','other','supplies','bag') returning id into old_product;
  update item_identifiers set canonical_item_id=old_product where organization_id=current_setting('test.semantic.org')::uuid and canonical_item_id=target;
  insert into canonical_redirects(organization_id,from_canonical_item_id,to_canonical_item_id)
    values(current_setting('test.semantic.org')::uuid,old_product,target);
end $$;
insert into semantic_cases values ('redirect',test_semantic_apply());
select is((select summary->'receipt'->>'canonical_item_id' from inference_results where id=(select id from semantic_cases where label='redirect')),
  (select summary->'receipt'->>'canonical_item_id' from inference_results where id=(select id from semantic_cases where label='first')),
  'an org-scoped canonical redirect cannot resurrect the merged product');

-- No accepted policy (every organization today): the product is looked up
-- without touching the catalog, and the reading waits for a person, who confirms
-- the camera's proposal or corrects it to the room item that actually moved.
select set_config('test.semantic.rice',(select summary->'receipt'->>'inventory_item_id' from inference_results
  where id=(select id from semantic_cases where label='first')),true);
select set_config('test.semantic.pasta',(select id::text from inventory_items
  where organization_id=current_setting('test.semantic.org')::uuid and display_name='Pasta'),true);
select set_config('test.semantic.rice_before',(select quantity_on_hand::text from inventory_items
  where id=current_setting('test.semantic.rice')::uuid),true);
select set_config('test.semantic.pasta_before',(select quantity_on_hand::text from inventory_items
  where id=current_setting('test.semantic.pasta')::uuid),true);
create temp table catalog_before as select
  (select count(*) from canonical_items) as products,(select count(*) from item_identifiers) as identifiers,
  (select count(*) from org_item_aliases) as aliases,(select count(*) from canonical_redirects) as redirects;
update org_settings set value='false' where organization_id=current_setting('test.semantic.org')::uuid and key='vision.auto_apply_enabled';
insert into semantic_cases values ('review_known',test_semantic_apply('{"quantity":2,"direction":"taken"}'));
insert into semantic_cases values ('review_new',test_semantic_apply('{}','{"name":"Oats"}'));
insert into semantic_cases values ('review_correct',test_semantic_apply('{"quantity":1}'));
select is((select count(*)::integer from inference_results where id in(select id from semantic_cases
  where label in ('review_known','review_new','review_correct')) and status='needs_review'
  and summary->>'review_reason'='semantic_policy_not_accepted'),3,
  'an identified reading with no accepted policy waits for a person');
select is((select pending_deltas from inference_results where id=(select id from semantic_cases where label='review_known')),
  jsonb_build_array(jsonb_build_object('source_index',0,'class_name','Acme Rice Brown 1 kg','quantity',-2,
    'quantity_basis','package_count','unit_name','bag','suggested_inventory_item_id',current_setting('test.semantic.rice'))),
  'the proposal is the measured take, offering the room''s matched item to confirm');
select ok((select not (pending_deltas->0 ? 'suggested_inventory_item_id') and (pending_deltas->0->>'quantity')::integer=3
  from inference_results where id=(select id from semantic_cases where label='review_new')),
  'a product the room does not stock is proposed with no item to confirm');
select results_eq($$select (select count(*) from canonical_items),(select count(*) from item_identifiers),
    (select count(*) from org_item_aliases),(select count(*) from canonical_redirects)$$,
  $$select products,identifiers,aliases,redirects from catalog_before$$,
  'an unaccepted reading writes no product, identifier, alias or redirect');
select is((select count(*)::integer from canonical_items where canonical_name='Acme Oats Brown 1 kg'),0,
  'an unaccepted reading of a new product creates no catalog entry');
select is((select count(*)::integer from inventory_changes where inference_result_id in(select id from semantic_cases
  where label in ('review_known','review_new','review_correct'))),0,'no count changes before a person answers');

select set_config('request.jwt.claim.sub',current_setting('test.semantic.owner'),true);
select lives_ok(format('select public.approve_inference_result_items(%L::uuid,%L::jsonb)',
  (select id from semantic_cases where label='review_known'),
  jsonb_build_array(jsonb_build_object('source_index',0,'inventory_item_id',current_setting('test.semantic.rice'),'quantity',-2))),
  'a reviewer confirms the camera''s proposal through the existing item review');
select is((select status from inference_results where id=(select id from semantic_cases where label='review_known')),
  'approved','the confirmed reading is approved');
select is((select quantity_on_hand from inventory_items where id=current_setting('test.semantic.rice')::uuid),
  current_setting('test.semantic.rice_before')::integer-2,'confirming applies the measured take');
select throws_ok(format('select public.approve_inference_result_items(%L::uuid,%L::jsonb)',
  (select id from semantic_cases where label='review_known'),
  jsonb_build_array(jsonb_build_object('source_index',0,'inventory_item_id',current_setting('test.semantic.rice'),'quantity',-2))),
  'P0001','conflict: result not awaiting review','a repeated confirmation is refused');
select is((select count(*)::integer from org_item_aliases where organization_id=current_setting('test.semantic.org')::uuid
  and source='camera_review'),0,'confirming the suggested item in one tap teaches the organization no alias');
select is((select count(*)::integer from inventory_changes where inference_result_id=(select id from semantic_cases where label='review_known')),1,
  'a confirmation applies the count exactly once');
select is((select quantity_on_hand from inventory_items where id=current_setting('test.semantic.rice')::uuid),
  current_setting('test.semantic.rice_before')::integer-2,'the refused repeat changes no count');
select lives_ok(format('select public.approve_inference_result_items(%L::uuid,%L::jsonb)',
  (select id from semantic_cases where label='review_correct'),
  jsonb_build_array(jsonb_build_object('source_index',null,'inventory_item_id',current_setting('test.semantic.pasta'),'quantity',1))),
  'a reviewer corrects the reading to the item that actually moved');
select is((select quantity_on_hand from inventory_items where id=current_setting('test.semantic.pasta')::uuid),
  current_setting('test.semantic.pasta_before')::integer+1,'the correction applies to the reviewer''s item');
select is((select quantity_on_hand from inventory_items where id=current_setting('test.semantic.rice')::uuid),
  current_setting('test.semantic.rice_before')::integer-2,'the camera''s guess is left untouched');
select is((select inventory_item_id::text from inventory_changes
  where inference_result_id=(select id from semantic_cases where label='review_correct')),
  current_setting('test.semantic.pasta'),'Activity records the corrected item');
select is((select count(*)::integer from org_item_aliases where organization_id=current_setting('test.semantic.org')::uuid
  and source='camera_review'),0,'a reviewer-added correction still teaches no alias');

-- Waiting for a person, the matched item is offered when its canonical unit is
-- a true synonym of the package (D2), and never when it is another unit (D3).
update canonical_items set unit_of_measure=' Bags' where id=(select canonical_item_id from inventory_items
  where id=current_setting('test.semantic.rice')::uuid);
insert into semantic_cases values ('review_plural_unit',test_semantic_apply('{"quantity":1,"direction":"taken"}'));
update canonical_items set unit_of_measure='each' where id=(select canonical_item_id from inventory_items
  where id=current_setting('test.semantic.rice')::uuid);
insert into semantic_cases values ('review_each_seen_as_bag',test_semantic_apply('{"quantity":1,"direction":"taken"}'));
update canonical_items set unit_of_measure='pack' where id=(select canonical_item_id from inventory_items
  where id=current_setting('test.semantic.rice')::uuid);
insert into semantic_cases values ('review_pack_seen_as_packet',
  test_semantic_apply('{"quantity":1,"direction":"taken"}','{"package_type":"packet"}'));
update canonical_items set unit_of_measure='bag' where id=(select canonical_item_id from inventory_items
  where id=current_setting('test.semantic.rice')::uuid);
select results_eq($$select sc.label,ir.summary->>'review_reason',ir.pending_deltas->0->>'suggested_inventory_item_id'
  from semantic_cases sc join inference_results ir on ir.id=sc.id
  where sc.label in ('review_plural_unit','review_each_seen_as_bag','review_pack_seen_as_packet') order by sc.label collate "C"$$,
  format($$values ('review_each_seen_as_bag','semantic_policy_not_accepted',null),
    ('review_pack_seen_as_packet','semantic_policy_not_accepted',null),
    ('review_plural_unit','semantic_policy_not_accepted',%L)$$,current_setting('test.semantic.rice')),
  'a plural canonical unit is offered for one tap; each against a bag and pack against a packet are not');
-- One container class (D3d): waiting for a person, a jar item is offered for a bottle
-- reading, and still for a jar reading, because the reading's unit is keyed too; the
-- proposal keeps the reading's own word. A box item is never offered for a carton.
update canonical_items set unit_of_measure='jar' where id=(select canonical_item_id from inventory_items
  where id=current_setting('test.semantic.rice')::uuid);
insert into semantic_cases values ('review_jar_seen_as_bottle',
  test_semantic_apply('{"quantity":1,"direction":"taken"}','{"package_type":"bottle"}'));
insert into semantic_cases values ('review_jar_seen_as_jar',
  test_semantic_apply('{"quantity":1,"direction":"taken"}','{"package_type":"jar"}'));
update canonical_items set unit_of_measure='box' where id=(select canonical_item_id from inventory_items
  where id=current_setting('test.semantic.rice')::uuid);
insert into semantic_cases values ('review_box_seen_as_carton',
  test_semantic_apply('{"quantity":1,"direction":"taken"}','{"package_type":"carton"}'));
update canonical_items set unit_of_measure='bag' where id=(select canonical_item_id from inventory_items
  where id=current_setting('test.semantic.rice')::uuid);
select results_eq($$select sc.label,ir.summary->>'review_reason',ir.pending_deltas->0->>'suggested_inventory_item_id',
    ir.pending_deltas->0->>'unit_name'
  from semantic_cases sc join inference_results ir on ir.id=sc.id
  where sc.label in ('review_jar_seen_as_bottle','review_jar_seen_as_jar','review_box_seen_as_carton')
  order by sc.label collate "C"$$,
  format($$values ('review_box_seen_as_carton','semantic_policy_not_accepted',null,'carton'),
    ('review_jar_seen_as_bottle','semantic_policy_not_accepted',%1$L,'bottle'),
    ('review_jar_seen_as_jar','semantic_policy_not_accepted',%1$L,'jar')$$,current_setting('test.semantic.rice')),
  'a jar item is offered for a bottle or a jar reading in the reading''s own word; a box is not for a carton');
select is((select summary ? 'catalog_suggestion' from inference_results
  where id=(select id from semantic_cases where label='review_plural_unit')),false,
  'only a room-catalog choice carries the catalog suggestion stamp');

-- The checks that guard an automatic write do not end a reading that waits for
-- a person. A take of a label the room does not stock, a matched product counted
-- in another unit, and a take larger than the recorded count each wait with no
-- item suggested, and the person names the item that actually moved.
do $$ declare c uuid; begin
  insert into canonical_items(canonical_name,vertical,category,unit_of_measure)
    values('Hand soap','other','supplies','each') returning id into c;
  insert into inventory_items(organization_id,room_id,canonical_item_id,display_name,quantity_on_hand)
    values(current_setting('test.semantic.org')::uuid,current_setting('test.semantic.room')::uuid,c,'Acme Soap Brown 1 kg',4);
end $$;
select set_config('test.semantic.soap',(select id::text from inventory_items
  where organization_id=current_setting('test.semantic.org')::uuid and display_name='Acme Soap Brown 1 kg'),true);
insert into semantic_cases values ('review_unmatched_take',
  test_semantic_apply('{"quantity":1,"direction":"taken"}','{"name":"Nitrile Gloves"}'));
insert into semantic_cases values ('review_other_unit',
  test_semantic_apply('{"quantity":1,"direction":"taken"}','{"name":"Soap","package_type":"bottle"}'));
insert into semantic_cases values ('review_over_take',test_semantic_apply('{"quantity":500,"direction":"taken"}'));
select is((select count(*)::integer from inference_results where id in(select id from semantic_cases
  where label in ('review_unmatched_take','review_other_unit','review_over_take')) and status='needs_review'
  and summary->>'review_reason'='semantic_policy_not_accepted'),3,
  'an unmatched take, another counting unit and a take beyond the count all wait for a person');
select is((select count(*)::integer from inference_results where id in(select id from semantic_cases
  where label in ('review_unmatched_take','review_other_unit','review_over_take'))
  and pending_deltas->0->>'source_index'='0' and not (pending_deltas->0 ? 'suggested_inventory_item_id')),3,
  'none of them offers an item to confirm as-is');
select is((select pending_deltas->0->>'quantity' from inference_results
  where id=(select id from semantic_cases where label='review_unmatched_take')),
  '-1','an unmatched take still proposes the measured count');
select set_config('test.semantic.pasta_mid',(select quantity_on_hand::text from inventory_items
  where id=current_setting('test.semantic.pasta')::uuid),true);
select lives_ok(format('select public.approve_inference_result_items(%L::uuid,%L::jsonb)',
  (select id from semantic_cases where label='review_unmatched_take'),
  jsonb_build_array(jsonb_build_object('source_index',null,'inventory_item_id',current_setting('test.semantic.pasta'),'quantity',-1))),
  'a person names the room item behind a take of a label nothing matched');
select is((select quantity_on_hand from inventory_items where id=current_setting('test.semantic.pasta')::uuid),
  current_setting('test.semantic.pasta_mid')::integer-1,'the named item loses the measured take');
select lives_ok(format('select public.approve_inference_result_items(%L::uuid,%L::jsonb)',
  (select id from semantic_cases where label='review_other_unit'),
  jsonb_build_array(jsonb_build_object('source_index',null,'inventory_item_id',current_setting('test.semantic.soap'),'quantity',-1))),
  'a person confirms a product the room counts in another unit');
select is((select quantity_on_hand from inventory_items where id=current_setting('test.semantic.soap')::uuid),3,
  'the reviewer''s count applies to that item');
select throws_ok(format('select public.approve_inference_result_items(%L::uuid,%L::jsonb)',
  (select id from semantic_cases where label='review_over_take'),
  jsonb_build_array(jsonb_build_object('source_index',null,'inventory_item_id',current_setting('test.semantic.rice'),'quantity',-500))),
  'P0001','conflict: removal exceeds quantity on hand','the review writer still refuses a take beyond the stock on hand');

-- A reading parked under the old gate kept the helper's own delta: no source
-- index and no suggestion. It is answered like any reading without a suggestion.
insert into semantic_cases values ('review_backlog',
  test_semantic_result('{"quantity":1,"direction":"taken"}','{"name":"Soap","package_type":"bottle"}'));
update inference_results set status='needs_review',
  pending_deltas='[{"class_name":"Acme Soap Brown 1 kg","quantity":-1,"quantity_basis":"package_count","unit_name":"bottle"}]'::jsonb,
  summary=summary||'{"review_reason":"semantic_policy_not_accepted"}'::jsonb
  where id=(select id from semantic_cases where label='review_backlog');
select throws_ok(format('select public.approve_inference_result_items(%L::uuid,%L::jsonb)',
  (select id from semantic_cases where label='review_backlog'),
  jsonb_build_array(jsonb_build_object('source_index',0,'inventory_item_id',current_setting('test.semantic.soap'),'quantity',-1))),
  'P0001','invalid: submitted edit does not match one pending detection',
  'an older parked reading has no camera proposal to confirm in one tap');
select lives_ok(format('select public.approve_inference_result_items(%L::uuid,%L::jsonb)',
  (select id from semantic_cases where label='review_backlog'),
  jsonb_build_array(jsonb_build_object('source_index',null,'inventory_item_id',current_setting('test.semantic.soap'),'quantity',-1))),
  'a person answers an older parked reading by naming the item');
select is((select quantity_on_hand from inventory_items where id=current_setting('test.semantic.soap')::uuid),2,
  'the older reading applies once a person names the item');

update org_settings set value='true' where organization_id=current_setting('test.semantic.org')::uuid and key='vision.auto_apply_enabled';
insert into semantic_cases values ('review_auto',test_semantic_apply('{"quantity":1}'));
select is((select status from inference_results where id=(select id from semantic_cases where label='review_auto')),
  'approved','with auto-apply on and an accepted policy a reading still applies on its own');
select is((select quantity_on_hand from inventory_items where id=current_setting('test.semantic.rice')::uuid),
  current_setting('test.semantic.rice_before')::integer-1,'the automatic path writes the count itself');
insert into semantic_cases values ('review_auto_new',test_semantic_apply('{}','{"name":"Oats"}'));
select is((select count(*)::integer from canonical_items where canonical_name='Acme Oats Brown 1 kg'),0,
  'an accepted automatic policy never creates a first-seen product');
select is((select summary->>'review_reason' from inference_results where id=(select id from semantic_cases where label='review_auto_new')),
  'product_identity_unreviewed','a new product remains an identity question under an accepted policy');

-- Explicitly naming the established item is the authority; the raw label is not.
select set_config('test.semantic.before_identity_review',(select quantity_on_hand::text from inventory_items
  where id=current_setting('test.semantic.rice')::uuid),true);
select lives_ok(format('select public.approve_inference_result_items(%L::uuid,%L::jsonb)',
  (select id from semantic_cases where label='unseen'),
  jsonb_build_array(jsonb_build_object('source_index',null,'inventory_item_id',current_setting('test.semantic.rice'),'quantity',3))),
  'a person can resolve a previously unseen identity to a verified room product');
select is((select quantity_on_hand from inventory_items where id=current_setting('test.semantic.rice')::uuid),
  current_setting('test.semantic.before_identity_review')::integer+3,'reviewed identity applies the chosen quantity once');
select is((select count(*)::integer from inventory_changes where inference_result_id=(select id from semantic_cases where label='unseen')),1,
  'reviewed identity produces exactly one inventory change');
select throws_ok(format('select public.approve_inference_result_items(%L::uuid,%L::jsonb)',
  (select id from semantic_cases where label='unseen'),
  jsonb_build_array(jsonb_build_object('source_index',null,'inventory_item_id',current_setting('test.semantic.rice'),'quantity',3))),
  'P0001','conflict: result not awaiting review','repeated identity approval cannot change stock twice');

-- Two cameras can describe the same physical take with independent request ids.
-- Neither observation has automatic count authority until cross-camera identity exists.
select set_config('test.semantic.before_overlap',(select sum(quantity_on_hand)::text from inventory_items
  where organization_id=current_setting('test.semantic.org')::uuid),true);
do $$ declare c uuid; begin
  insert into cameras(organization_id,label,connection_type,status,agent_ref,room_id,
    frame_egress_acknowledged_at,frame_egress_acknowledged_by)
  values(current_setting('test.semantic.org')::uuid,'Second view','rtsp','paused',
    current_setting('test.semantic.agent')::uuid,current_setting('test.semantic.room')::uuid,
    now(),current_setting('test.semantic.owner')::uuid) returning id into c;
  insert into zones(organization_id,camera_id,label,bounding_box)
    select organization_id,c,'Inventory area',bounding_box from zones
    where camera_id=current_setting('test.semantic.camera')::uuid and label='Inventory area';
  perform set_config('test.semantic.second_camera',c::text,true);
end $$;
insert into semantic_cases values('overlap_first',test_semantic_apply('{"direction":"taken","quantity":1}'));
select set_config('test.semantic.camera',current_setting('test.semantic.second_camera'),true);
insert into semantic_cases values('overlap_second',test_semantic_apply('{"direction":"taken","quantity":1}'));
select is((select count(*)::integer from inference_results where id in
  (select id from semantic_cases where label in ('overlap_first','overlap_second'))
  and status='needs_review' and summary->>'review_reason'='multiple_camera_coverage'),2,
  'independent cameras observing the same take both require review');
select is((select sum(quantity_on_hand)::text from inventory_items
  where organization_id=current_setting('test.semantic.org')::uuid),current_setting('test.semantic.before_overlap'),
  'overlapping observations cannot decrement the room stock twice');
select is((select count(*)::integer from inventory_changes where inference_result_id in
  (select id from semantic_cases where label in ('overlap_first','overlap_second'))),0,
  'multi-camera observations have no automatic ledger writes');

grant select on semantic_cases to authenticated;
select set_config('request.jwt.claim.role','authenticated',true);
select test_set_auth_uid(current_setting('test.semantic.owner')::uuid);
select throws_like($$select public.set_org_setting('vision.semantic_accepted_policy','{}'::jsonb)$$,
  '%unknown setting key%','an organization administrator cannot self-accept an unvalidated model');
select lives_ok(format('select public.undo_inventory_change(%L::uuid)',
  (select summary->'receipt'->>'change_id' from inference_results where id=(select id from semantic_cases where label='first'))),
  'normal Activity undo reverses the camera addition');
select throws_like(format('select public.undo_inventory_change(%L::uuid)',
  (select summary->'receipt'->>'change_id' from inference_results where id=(select id from semantic_cases where label='first'))),
  '%already undone%','the same camera movement cannot be undone twice');

select * from finish();
rollback;
