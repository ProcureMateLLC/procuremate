\i supabase/tests/setup.sql
begin;
select no_plan();

-- These are fresh, unregistered products. Every fixture starts with an empty
-- room, so a passing create cannot come from a manually prepared item.
create function pg_temp.new_product(p_name text, p_before integer default 0,
  p_after integer default 1, p_package text default 'bottle') returns uuid
language plpgsql as $$
declare o uuid; u uuid; l uuid; r uuid; a uuid; c uuid; result_id uuid; catalog jsonb;
  box jsonb := '{"x":0.1,"y":0.1,"width":0.7,"height":0.8}';
begin
  perform set_config('request.jwt.claim.role','service_role',true);
  perform set_config('request.jwt.claim.sub','',true);
  perform set_config('request.jwt.claims','{"role":"service_role"}',true);
  select org_id,user_id into o,u from test_make_camera_org('new-product-'||gen_random_uuid());
  insert into locations(organization_id,name) values(o,'Building') returning id into l;
  insert into rooms(organization_id,location_id,name) values(o,l,'Shelf') returning id into r;
  insert into agents(organization_id,name,token_hash,status)
    values(o,'Desktop',gen_random_uuid()::text,'online') returning id into a;
  insert into cameras(organization_id,label,connection_type,status,agent_ref,room_id,needs_credentials,
    frame_egress_acknowledged_at,frame_egress_acknowledged_by)
    values(o,'Shelf','rtsp','active',a,r,false,now(),u) returning id into c;
  insert into zones(organization_id,camera_id,label,bounding_box) values(o,c,'Inventory area',box);
  insert into org_settings(organization_id,key,value) values
    (o,'vision.auto_apply_enabled','true'),
    (o,'vision.semantic_accepted_policy',jsonb_build_object('mode','autonomous',
      'accepted_at',now()-interval '1 hour','accepted_by',u));
  catalog := camera_attribution.room_product_catalog(o,r);
  insert into inference_results(organization_id,camera_id,agent_ref,source_room_id,captured_at,
    agent_request_id,summary,deltas,status,source_monitoring_box,monitoring_config_revision)
    values(o,c,a,r,clock_timestamp(),gen_random_uuid()::text,
      jsonb_build_object('contract','semantic-v1','event_type','product_change',
        'semantic',jsonb_build_object('product',jsonb_build_object('name',p_name,'brand','Fixture',
          'variant','','size','','package_type',p_package),'quantity',1,'quantity_basis','package_count',
          'direction','added','model_id','sha256:'||repeat('d',64),'policy_id','sha256:'||repeat('e',64)),
        'catalog_selection',jsonb_build_object('contract','room-catalog-v1','snapshot_id',catalog->>'snapshot_id',
          'status','not_on_list','inventory_item_id',null),
        'observed_label',jsonb_build_object('visible_text','Fixture '||p_name,'identity_readable',true),
        'quantity_evidence',jsonb_build_object('kind','individual','packages_moved',1,'units_per_package',1,
          'label_text','','before',p_before,'after',p_after)),
      jsonb_build_array(jsonb_build_object('class_name','Fixture '||p_name,'quantity',1,
        'quantity_basis','package_count','unit_name',p_package)),
      'pending',box,public.camera_monitoring_config_revision(r,box)) returning id into result_id;
  return result_id;
end $$;
create temp table cases(label text primary key,id uuid);
create function pg_temp.result(p_label text) returns uuid language sql as $$
  select id from cases where label=p_label $$;
create function pg_temp.state(p_label text) returns text language sql as $$
  select status::text from inference_results where id=pg_temp.result(p_label) $$;
create function pg_temp.items(p_label text) returns integer language sql as $$
  select count(*)::integer from inventory_items where organization_id=(
    select organization_id from inference_results where id=pg_temp.result(p_label)) $$;
create function pg_temp.stock(p_label text) returns integer language sql as $$
  select quantity_on_hand from inventory_items where id=(select
    (summary->'receipt'->>'inventory_item_id')::uuid from inference_results where id=pg_temp.result(p_label)) $$;

insert into cases values('clear',pg_temp.new_product('Legend'));
select public.apply_inference_result(pg_temp.result('clear'));
select is(pg_temp.state('clear'),'approved','the real not_on_list camera transport creates inventory automatically');
select is(pg_temp.items('clear'),1,'exactly one room item is created without preregistration');
select is(pg_temp.stock('clear'),1,'the new item starts with the observed shelf count');
select is((select unit from inventory_items where organization_id=(select organization_id from inference_results
  where id=pg_temp.result('clear'))),'bottle','the room row keeps the observed package unit');
select is((select reorder_point from inventory_items where organization_id=(select organization_id from inference_results
  where id=pg_temp.result('clear'))),0,'no par or purchasing preference is invented');
select is((select count(*)::integer from inventory_changes where inference_result_id=pg_temp.result('clear')
  and source='camera' and created_by is null),1,'Activity attributes the initial stock to the camera');
select public.apply_inference_result(pg_temp.result('clear'));
select is(pg_temp.items('clear'),1,'a retry does not create another room item');
select is((select count(*)::integer from inventory_changes where inference_result_id=pg_temp.result('clear')),1,
  'a retry does not count the same initial stock twice');

insert into cases values('existing-shelf',pg_temp.new_product('Cedar',2,3));
select public.apply_inference_result(pg_temp.result('existing-shelf'));
select is(pg_temp.stock('existing-shelf'),3,'initial stock is the observed total, not just the one item moved');
select is((select quantity_delta from inventory_changes where inference_result_id=pg_temp.result('existing-shelf')),3,
  'the entire initial count is recorded in the ledger');

insert into cases values('off',pg_temp.new_product('Off'));
update org_settings set value='false' where key='vision.auto_apply_enabled' and organization_id=(
  select organization_id from inference_results where id=pg_temp.result('off'));
select public.apply_inference_result(pg_temp.result('off'));
select is(pg_temp.state('off'),'needs_review','the existing off switch still requires review');
select is(pg_temp.items('off'),0,'off creates no room item');
select is((select count(*)::integer from canonical_items where canonical_name='Fixture Off'),0,
  'off creates no shared catalog entry');

insert into cases values('uncertain',pg_temp.new_product('Uncertain'));
update inference_results set summary=jsonb_set(summary,'{catalog_selection,status}','"uncertain"')
  where id=pg_temp.result('uncertain');
select public.apply_inference_result(pg_temp.result('uncertain'));
select is(pg_temp.items('uncertain'),0,'uncertain identity is not evidence of a new product');

-- Unknown values cannot masquerade as the validated camera transport.
insert into cases values('invalid-status',pg_temp.new_product('Invalid Status'));
update inference_results set summary=jsonb_set(summary,'{catalog_selection,status}','"not_listed"')
  where id=pg_temp.result('invalid-status');
select public.apply_inference_result(pg_temp.result('invalid-status'));
select is(pg_temp.items('invalid-status'),0,'the former fixture-only status cannot create a product');
select is(pg_temp.state('invalid-status'),'needs_review','unknown catalog statuses stay in Review');

insert into cases values('unseen-count',pg_temp.new_product('Unseen',null,null));
select public.apply_inference_result(pg_temp.result('unseen-count'));
select is(pg_temp.items('unseen-count'),0,'an unseen shelf total never becomes an invented starting count');

insert into cases values('ungrounded',pg_temp.new_product('Invented'));
update inference_results set summary=jsonb_set(summary,'{observed_label,visible_text}','"Fixture Other"')
  where id=pg_temp.result('ungrounded');
select public.apply_inference_result(pg_temp.result('ungrounded'));
select is(pg_temp.items('ungrounded'),0,'a name absent from the observed label cannot create stock');

insert into cases values('stale',pg_temp.new_product('Stale'));
update inference_results set summary=jsonb_set(summary,'{catalog_selection,snapshot_id}',
  to_jsonb('sha256:'||repeat('0',64))) where id=pg_temp.result('stale');
select public.apply_inference_result(pg_temp.result('stale'));
select is(pg_temp.items('stale'),0,'a stale catalog cannot establish that the product is absent');

insert into cases values('take',pg_temp.new_product('Take',1,0));
update inference_results set summary=jsonb_set(summary,'{semantic,direction}','"taken"'),
  deltas=jsonb_set(deltas,'{0,quantity}','-1') where id=pg_temp.result('take');
select public.apply_inference_result(pg_temp.result('take'));
select is(pg_temp.items('take'),0,'an unknown take does not create zero or negative inventory');

insert into cases values('sealed',pg_temp.new_product('Sealed',0,1,'box'));
select public.apply_inference_result(pg_temp.result('sealed'));
select is(pg_temp.items('sealed'),0,'uncertain sealed-case units still require review');

insert into cases values('drink-pack',pg_temp.new_product('Sparkling',0,12,'can'));
update inference_results set summary=jsonb_set(jsonb_set(jsonb_set(summary,
  '{semantic,quantity}','12'),'{observed_label,visible_text}','"Fixture Sparkling 12 cans"'),
  '{quantity_evidence}','{"kind":"beverage_pack","packages_moved":1,"units_per_package":12,"label_text":"12 cans","before":0,"after":12}'),
  deltas=jsonb_set(deltas,'{0,quantity}','12') where id=pg_temp.result('drink-pack');
select public.apply_inference_result(pg_temp.result('drink-pack'));
select is(pg_temp.stock('drink-pack'),12,'a checked drink pack establishes twelve inner units, not twelve cases');
select is((select unit from inventory_items where organization_id=(select organization_id from inference_results
  where id=pg_temp.result('drink-pack'))),'can','a drink pack keeps the inner can unit');

insert into cases values('backlog',pg_temp.new_product('Backlog'));
update inference_results set summary=summary||'{"review_reason":"semantic_policy_not_accepted"}'
  where id=pg_temp.result('backlog');
select public.apply_inference_result(pg_temp.result('backlog'));
select is(pg_temp.items('backlog'),0,'releasing an old Review card never silently creates its product');

-- An earlier unidentified action may already account for stock on the shelf.
insert into cases values('earlier',pg_temp.new_product('Earlier'));
insert into inference_results(organization_id,camera_id,agent_ref,source_room_id,captured_at,agent_request_id,
  summary,deltas,pending_deltas,status,source_monitoring_box,monitoring_config_revision)
select organization_id,camera_id,agent_ref,source_room_id,captured_at-interval '1 minute',gen_random_uuid()::text,
  '{"contract":"semantic-v1","review_reason":"action_unknown"}','[]','[]','needs_review',
  source_monitoring_box,monitoring_config_revision from inference_results where id=pg_temp.result('earlier');
select public.apply_inference_result(pg_temp.result('earlier'));
select is(pg_temp.items('earlier'),0,'an earlier unresolved identity holds the initial count');

-- A short and a fuller label are not two distinct products by default.
insert into cases values('partial',pg_temp.new_product('Legend Spirit'));
insert into inventory_items(organization_id,room_id,canonical_item_id,display_name,unit,quantity_on_hand,created_at)
select r.organization_id,r.source_room_id,ci.id,'Fixture Legend','bottle',1,now()-interval '1 day'
  from inference_results r cross join canonical_items ci
  where r.id=pg_temp.result('partial') and ci.canonical_name='Fixture Legend';
update inference_results r set summary=jsonb_set(summary,'{catalog_selection,snapshot_id}',
  camera_attribution.room_product_catalog(r.organization_id,r.source_room_id)->'snapshot_id')
  where id=pg_temp.result('partial');
select public.apply_inference_result(pg_temp.result('partial'));
select is(pg_temp.items('partial'),1,'a partial/full label collision does not create a duplicate');
select is(pg_temp.state('partial'),'needs_review','a partial identity collision remains answerable in Review');

insert into cases values('partial-brand',pg_temp.new_product('Legend Spirit'));
insert into inventory_items(organization_id,room_id,canonical_item_id,display_name,brand,unit,quantity_on_hand,created_at)
select r.organization_id,r.source_room_id,ci.id,'Fixture Legend','Fixture','bottle',1,now()-interval '1 day'
  from inference_results r cross join canonical_items ci
  where r.id=pg_temp.result('partial-brand') and ci.canonical_name='Fixture Legend';
update inference_results r set summary=jsonb_set(jsonb_set(jsonb_set(summary,
  '{catalog_selection,snapshot_id}',camera_attribution.room_product_catalog(r.organization_id,r.source_room_id)->'snapshot_id'),
  '{semantic,product,brand}','""'),'{observed_label,visible_text}','"Legend Spirit"')
  where id=pg_temp.result('partial-brand');
select public.apply_inference_result(pg_temp.result('partial-brand'));
select is(pg_temp.items('partial-brand'),1,'omitting the brand on a fuller label cannot create a duplicate');
select is(pg_temp.state('partial-brand'),'needs_review','a brand-reading difference leaves identity to Review');

insert into cases values('alt-name',pg_temp.new_product('Soap'));
insert into canonical_items(canonical_name,alt_names,vertical,category,unit_of_measure)
  values('Fixture Beauty Bar',array['Fixture Soap'],'other','uncategorized','bottle');
insert into inventory_items(organization_id,room_id,canonical_item_id,display_name,brand,unit,quantity_on_hand,created_at)
select r.organization_id,r.source_room_id,ci.id,ci.canonical_name,'Fixture','bottle',1,now()-interval '1 day'
  from inference_results r cross join canonical_items ci
  where r.id=pg_temp.result('alt-name') and ci.canonical_name='Fixture Beauty Bar';
update inference_results r set summary=jsonb_set(summary,'{catalog_selection,snapshot_id}',
  camera_attribution.room_product_catalog(r.organization_id,r.source_room_id)->'snapshot_id')
  where id=pg_temp.result('alt-name');
select public.apply_inference_result(pg_temp.result('alt-name'));
select is(pg_temp.items('alt-name'),1,'an exact canonical alternate name prevents a duplicate room item');
select is(pg_temp.state('alt-name'),'needs_review','an unmatched choice for an existing alternate name asks for review');

insert into cases values('plural',pg_temp.new_product('Soap Bars'));
insert into canonical_items(canonical_name,vertical,category,unit_of_measure)
  values('Fixture Soap Bar','other','supplies','bottle');
insert into inventory_items(organization_id,room_id,canonical_item_id,display_name,brand,unit,quantity_on_hand,created_at)
select r.organization_id,r.source_room_id,ci.id,ci.canonical_name,'Fixture','bottle',4,now()-interval '1 day'
  from inference_results r cross join canonical_items ci
  where r.id=pg_temp.result('plural') and ci.canonical_name='Fixture Soap Bar';
update inference_results r set summary=jsonb_set(summary,'{catalog_selection,snapshot_id}',
  camera_attribution.room_product_catalog(r.organization_id,r.source_room_id)->'snapshot_id')
  where id=pg_temp.result('plural');
select public.apply_inference_result(pg_temp.result('plural'));
select is(pg_temp.items('plural'),1,'singular/plural wording drift cannot create a second room product');
select is(pg_temp.state('plural'),'needs_review','a normalized near-name is a hold, not authority to merge');
select is((select count(*)::integer from canonical_items where canonical_name='Fixture Soap Bars'),0,
  'a plural reading does not create a duplicate canonical either');
insert into cases values('plural-other-org',pg_temp.new_product('Soap Bars'));
select public.apply_inference_result(pg_temp.result('plural-other-org'));
select is(pg_temp.items('plural-other-org'),0,'a normalized existing shared product also prevents duplication in another workspace');
select ok(camera_attribution.product_labels_overlap('Fixture A & B Soap','Fixture','Fixture A and B Soap','Fixture'),
  'ampersand wording drift is a possible identity collision');
select ok(camera_attribution.product_labels_overlap('Fixture Tom''s Soap','Fixture','Fixture Toms Soap','Fixture'),
  'apostrophe wording drift is a possible identity collision');

insert into cases values('distinct-variant',pg_temp.new_product('Soap Lavender'));
insert into inventory_items(organization_id,room_id,display_name,brand,unit,quantity_on_hand,created_at)
select organization_id,source_room_id,'Fixture Soap Mint','Fixture','bottle',4,now()-interval '1 day'
  from inference_results where id=pg_temp.result('distinct-variant');
update inference_results r set summary=jsonb_set(summary,'{catalog_selection,snapshot_id}',
  camera_attribution.room_product_catalog(r.organization_id,r.source_room_id)->'snapshot_id')
  where id=pg_temp.result('distinct-variant');
select public.apply_inference_result(pg_temp.result('distinct-variant'));
select is(pg_temp.state('distinct-variant'),'approved','distinct fully read variants can be added separately');
select is(pg_temp.items('distinct-variant'),2,'the new variant does not merge into the existing one');

insert into cases values('unlinked',pg_temp.new_product('Unlinked'));
insert into inventory_items(organization_id,room_id,display_name,unit,quantity_on_hand,created_at)
select organization_id,source_room_id,'Fixture Unlinked','bottle',4,now()-interval '1 day'
  from inference_results where id=pg_temp.result('unlinked');
update inference_results r set summary=jsonb_set(summary,'{catalog_selection,snapshot_id}',
  camera_attribution.room_product_catalog(r.organization_id,r.source_room_id)->'snapshot_id')
  where id=pg_temp.result('unlinked');
select public.apply_inference_result(pg_temp.result('unlinked'));
select is(pg_temp.items('unlinked'),1,'an older row without a canonical product still prevents a duplicate');
select is(pg_temp.state('unlinked'),'needs_review','an unlinked existing item remains a human identity decision');

insert into cases values('other-room',pg_temp.new_product('Shared'));
do $$ declare r inference_results%rowtype; canonical_id uuid; other_room uuid;
begin
  select * into r from inference_results where id=pg_temp.result('other-room');
  insert into canonical_items(canonical_name,vertical,category,unit_of_measure)
    values('Fixture Shared','other','uncategorized','bottle') returning id into canonical_id;
  insert into rooms(organization_id,location_id,name)
    select organization_id,location_id,'Other shelf' from rooms where id=r.source_room_id returning id into other_room;
  insert into inventory_items(organization_id,room_id,canonical_item_id,display_name,unit,quantity_on_hand,created_at)
    values(r.organization_id,other_room,canonical_id,'Fixture Shared','bottle',7,now()-interval '1 day');
end $$;
select public.apply_inference_result(pg_temp.result('other-room'));
select is(pg_temp.state('other-room'),'approved','an exact compatible product may be stocked in a new room');
select is(pg_temp.items('other-room'),2,'the existing room row is kept and the watched room gets its own row');
select is(pg_temp.stock('other-room'),1,'the new room receives only its observed shelf count');
select is((select count(distinct canonical_item_id)::integer from inventory_items where organization_id=(
  select organization_id from inference_results where id=pg_temp.result('other-room'))),1,
  'both rooms share the same canonical product');
select is((select max(quantity_on_hand) from inventory_items where organization_id=(
  select organization_id from inference_results where id=pg_temp.result('other-room'))),7,'the other room is unchanged');

insert into canonical_items(canonical_name,vertical,category,unit_of_measure)
  values('Fixture Unit conflict','other','uncategorized','can');
insert into cases values('unit',pg_temp.new_product('Unit conflict'));
select public.apply_inference_result(pg_temp.result('unit'));
select is(pg_temp.items('unit'),0,'an incompatible existing canonical unit is not reused or duplicated');

insert into cases values('truncated',pg_temp.new_product('Overflow'));
insert into inventory_items(organization_id,room_id,display_name,unit,quantity_on_hand,created_at)
select r.organization_id,r.source_room_id,'Existing item '||n,'each',1,now()-interval '1 day'
  from inference_results r cross join generate_series(1,101) n where r.id=pg_temp.result('truncated');
update inference_results r set summary=jsonb_set(summary,'{catalog_selection,snapshot_id}',
  camera_attribution.room_product_catalog(r.organization_id,r.source_room_id)->'snapshot_id')
  where id=pg_temp.result('truncated');
select public.apply_inference_result(pg_temp.result('truncated'));
select is(pg_temp.items('truncated'),101,'a current but truncated catalog is not proof that a product is new');

insert into cases values('late',pg_temp.new_product('Late'));
update inference_results set captured_at=now()-interval '15 minutes' where id=pg_temp.result('late');
select public.apply_inference_result(pg_temp.result('late'));
select is(pg_temp.items('late'),0,'a delayed observation does not establish current shelf stock');

insert into cases values('pre-opt-in',pg_temp.new_product('Before opt in'));
update org_settings set value=jsonb_set(value,'{accepted_at}',to_jsonb(clock_timestamp()+interval '1 second'))
  where key='vision.semantic_accepted_policy' and organization_id=(select organization_id from inference_results
    where id=pg_temp.result('pre-opt-in'));
select public.apply_inference_result(pg_temp.result('pre-opt-in'));
select is(pg_temp.items('pre-opt-in'),0,'the camera observation must follow the automatic-mode opt-in');

insert into cases values('halted',pg_temp.new_product('Halted'));
update camera_attribution.autonomy_halt set halted=true where id;
select public.apply_inference_result(pg_temp.result('halted'));
select is(pg_temp.items('halted'),0,'the global halt also stops new-product creation');
update camera_attribution.autonomy_halt set halted=false where id;

insert into cases values('later-count',pg_temp.new_product('Counted later'));
insert into scan_commits(organization_id,room_id,request_id,committed_by,line_count,receipt,created_at)
select r.organization_id,r.source_room_id,gen_random_uuid()::text,u.id,0,'{}',clock_timestamp()
  from inference_results r join users u on u.organization_id=r.organization_id and u.role='owner'
  where r.id=pg_temp.result('later-count');
select public.apply_inference_result(pg_temp.result('later-count'));
select is(pg_temp.items('later-count'),0,'a newer room count supersedes an unseen-product observation');

insert into cases values('removed',pg_temp.new_product('Removed'));
insert into inventory_items(organization_id,room_id,display_name,unit,quantity_on_hand,created_at,removed_at)
select organization_id,source_room_id,'Fixture Removed','bottle',0,now()-interval '2 days',now()-interval '1 day'
  from inference_results where id=pg_temp.result('removed');
select public.apply_inference_result(pg_temp.result('removed'));
select is(pg_temp.items('removed'),1,'an intentionally removed product is not recreated');
select is(pg_temp.state('removed'),'needs_review','a removed product needs an explicit decision');

-- Private helpers never become a bypass around the outer tenant/camera gate.
select ok(not has_function_privilege('anon',
  'public.resolve_exact_canonical_product(text,text,public.vertical_t,text,text,jsonb)','execute'),
  'anonymous callers cannot write the shared product catalog');
select ok(not has_function_privilege('authenticated',
  'public.resolve_exact_canonical_product(text,text,public.vertical_t,text,text,jsonb)','execute'),
  'signed-in callers cannot bypass the validated manual-add route');
select ok(has_function_privilege('service_role',
  'public.resolve_exact_canonical_product(text,text,public.vertical_t,text,text,jsonb)','execute'),
  'the trusted manual-add route can resolve an exact product atomically');
select set_config('request.jwt.claim.role','authenticated',true);
select throws_ok($$select public.resolve_exact_canonical_product('Forbidden product',null,'other','other','each')$$,
  'P0001','forbidden: service role required','the catalog writer also verifies the service-role claim');
select set_config('request.jwt.claim.role','service_role',true);
select throws_ok($$select public.resolve_exact_canonical_product('   ',null,'other','other','each')$$,
  'P0001','invalid: product identity','empty product identities cannot enter the shared catalog');
insert into canonical_items(canonical_name,alt_names,vertical,category,unit_of_measure)
  values('Atomic Cedar Rinse',array['Atomic Cedar Mouthwash'],'other','supplies','bottle');
select is((select canonical_name from public.resolve_exact_canonical_product(
  'atomic cedar mouthwash',null,'other','other','each')),'Atomic Cedar Rinse',
  'the atomic resolver reuses an exact alternate name and returns its stored metadata');
select is((select unit_of_measure from public.resolve_exact_canonical_product(
  'Atomic Cedar Rinse',null,'other','other','each')),'bottle',
  'reusing a canonical does not overwrite its unit with a caller fallback');
insert into canonical_items(canonical_name,alt_names,vertical,category,unit_of_measure)
  values('Atomic Ambiguous A',array['Atomic Ambiguous'],'other','supplies','bottle'),
    ('Atomic Ambiguous B',array['Atomic Ambiguous'],'other','supplies','bottle');
select throws_ok($$select public.resolve_exact_canonical_product('Atomic Ambiguous',null,'other','other','each')$$,
  'P0001','conflict: product identity is ambiguous','ambiguous existing names do not select an arbitrary product');
select throws_ok($$select public.resolve_exact_canonical_product('Fixture Soap Bars',null,'other','other','bottle','[]')$$,
  'PT409','catalog changed during product resolution','a stale catalog returns an HTTP conflict without PostgREST serialization retries');
select is((select count(*)::integer from canonical_items where canonical_name='Fixture Soap Bars'),0,
  'the stale manual resolution leaves no duplicate canonical');
select lives_ok($$select public.resolve_exact_canonical_product('Atomic New Product',null,'other','other','each',
  (select coalesce(jsonb_agg(jsonb_build_object('id',ci.id,'canonical_name',ci.canonical_name,'alt_names',ci.alt_names,
    'category',ci.category,'unit_of_measure',ci.unit_of_measure)),'[]') from canonical_items ci where ci.vertical='other'))$$,
  'a new manual product still registers when its matching snapshot is current');
select ok(not has_function_privilege('anon','camera_attribution.add_new_camera_product(uuid)','execute'),
  'anonymous callers cannot create camera products');
select ok(not has_function_privilege('authenticated','camera_attribution.add_new_camera_product(uuid)','execute'),
  'signed-in users cannot call the internal writer directly');
select ok(not has_function_privilege('service_role','camera_attribution.add_new_camera_product(uuid)','execute'),
  'even service callers must go through the existing ingestion gate');
insert into cases values('cross-org',pg_temp.new_product('Other tenant'));
update inference_results set source_room_id=(select source_room_id from inference_results where id=pg_temp.result('clear'))
  where id=pg_temp.result('cross-org');
select public.apply_inference_result(pg_temp.result('cross-org'));
select is(pg_temp.items('cross-org'),0,'a source room in another organization creates no stock');
select is(pg_temp.items('clear'),1,'the other organization is untouched');

-- A ledger failure rolls back the shared product too, not just the tenant row.
insert into cases values('rollback',pg_temp.new_product('Rollback'));
select set_config('test.new.rollback.org',(select organization_id::text from inference_results
  where id=pg_temp.result('rollback')),true);
create function pg_temp.reject_new_ledger() returns trigger language plpgsql as $$ begin
  if new.organization_id::text=current_setting('test.new.rollback.org',true) then
    raise exception 'test ledger failure';
  end if;
  return new;
end $$;
create trigger test_new_product_rollback before insert on inventory_changes for each row
  execute function pg_temp.reject_new_ledger();
select throws_ok(format('select public.apply_inference_result(%L)',pg_temp.result('rollback')),
  'P0001','test ledger failure','a failed ledger write aborts the entire creation');
select is(pg_temp.items('rollback'),0,'rollback leaves no room row');
select is((select count(*)::integer from canonical_items where canonical_name='Fixture Rollback'),0,
  'rollback leaves no shared catalog product');
select is(pg_temp.state('rollback'),'pending','rollback leaves the result retryable');
drop trigger test_new_product_rollback on inventory_changes;

-- Existing Undo reverses the initial count and retains history and later stock.
select set_config('test.new.undo.change',(select id::text from inventory_changes
  where inference_result_id=pg_temp.result('clear')),true);
select public.apply_inventory_change(r.organization_id,ic.inventory_item_id,2,'manual',null,'later stock',null)
  from inference_results r join inventory_changes ic on ic.inference_result_id=r.id where r.id=pg_temp.result('clear');
select test_set_auth_uid((select u.id from users u join inference_results r on r.organization_id=u.organization_id
  where r.id=pg_temp.result('clear') and u.role='owner'));
select lives_ok($$select public.undo_inventory_change(current_setting('test.new.undo.change')::uuid)$$,
  'a person can undo the automatic initial count');
reset role;
select is(pg_temp.stock('clear'),2,'undo preserves the two units added afterward');
select is(pg_temp.items('clear'),1,'undo retains the product and its history');

select * from finish();
rollback;
