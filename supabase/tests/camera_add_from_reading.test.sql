-- add_camera_reading_to_room (20261012180000): a person adds the product a camera
-- reading saw to that reading's room with the count on the shelf now, and the
-- reading closes as rejected + review_resolution 'added_to_room' without its change.
--
-- Order matters here, as in 20261011213141_camera_gate_hardening.test.sql. The
-- "refused before the inventory lock" harness runs FIRST: a second session (dblink)
-- holds ROW EXCLUSIVE on inventory_items, as an in-flight stock write does, and
-- this session waits at most 200ms for a lock, so a refusal decided before the
-- LOCK TABLE comes back as its own message and a call that queued first comes
-- back as 55P03. Nothing before the harness may take the review lock in this
-- session's own transaction (a successful add, or apply_inference_result, keeps
-- SHARE ROW EXCLUSIVE until the final rollback), or the second session would wait
-- on us forever. So every harness reading is inserted directly, and the successful
-- adds, the gate-made reading and every refusal decided under the lock run only
-- after the second session has rolled back and disconnected.
\i supabase/tests/setup.sql
begin;
create extension if not exists dblink with schema extensions;
select plan(58);

-- Ids live in transaction-local settings: a temp table is unreadable once a test
-- switches to `authenticated` (see 20260801_ai_credit).
do $$
declare o uuid; u uuid; b uuid; bu uuid; a uuid; c uuid; r uuid; l uuid; un uuid;
  s uuid := gen_random_uuid(); m uuid := gen_random_uuid(); g uuid := gen_random_uuid();
  mint uuid; floss uuid; listed uuid; listed_item uuid; merged_from uuid; merged_to uuid;
  chain_a uuid; chain_b uuid; chain_c uuid; onlist_from uuid; onlist_to uuid; removed_ci uuid;
  removed_item uuid; listed_target_item uuid; gargle uuid;
begin
  perform set_config('request.jwt.claim.role','service_role',true);
  select org_id, user_id into o, u from test_make_camera_org('AddFromReading');
  select org_id, user_id into b, bu from test_make_org('AddFromReadingNeighbour');
  insert into auth.users(id,email) values
    (s,'add-staff@example.test'),(m,'add-removed@example.test'),(g,'add-manager@example.test');
  insert into users(id,organization_id,email,name,role) values
    (s,o,'add-staff@example.test','Staff','staff'),
    (m,o,'add-removed@example.test','Removed','owner'),
    (g,o,'add-manager@example.test','Manager','manager');
  insert into locations (organization_id,name) values(o,'Building') returning id into l;
  insert into agents (organization_id,name,token_hash,status)
    values(o,'Desktop','add-from-reading-token','online') returning id into a;
  insert into cameras (organization_id,label,connection_type,status,agent_ref,needs_credentials,
    frame_egress_acknowledged_at,frame_egress_acknowledged_by)
    values(o,'Supply room','rtsp','active',a,false,now(),u) returning id into c;
  insert into rooms (organization_id,location_id,name) values(o,l,'Supply room') returning id into r;
  update public.cameras set room_id=r where id=c;
  insert into zones (organization_id,camera_id,label,bounding_box)
    values(o,c,'Inventory area','{"x":0.1,"y":0.1,"width":0.7,"height":0.8}');
  un := public.ensure_unassigned_room(o);
  -- The product the camera saw: a shared catalog entry counted each, so the room
  -- unit the add sets is what makes it a bottle there.
  insert into canonical_items(canonical_name,vertical,category,unit_of_measure)
    values('Listerine Cool Mint','other','supplies','each') returning id into mint;
  insert into canonical_items(canonical_name,vertical,category,unit_of_measure)
    values('Acme Floss','other','supplies','each') returning id into floss;
  -- Already on the room's list.
  insert into canonical_items(canonical_name,vertical,category,unit_of_measure)
    values('Acme Rinse','other','supplies','bottle') returning id into listed;
  insert into inventory_items(organization_id,room_id,canonical_item_id,display_name,quantity_on_hand)
    values(o,r,listed,'Acme Rinse',7) returning id into listed_item;
  -- Merged products: one redirect, a chain, and a redirect onto a listed product.
  insert into canonical_items(canonical_name,vertical,category,unit_of_measure) values
    ('Old Mouthwash','other','supplies','each') returning id into merged_from;
  insert into canonical_items(canonical_name,vertical,category,unit_of_measure) values
    ('New Mouthwash','other','supplies','each') returning id into merged_to;
  insert into canonical_items(canonical_name,vertical,category,unit_of_measure) values
    ('Chain A','other','supplies','each') returning id into chain_a;
  insert into canonical_items(canonical_name,vertical,category,unit_of_measure) values
    ('Chain B','other','supplies','each') returning id into chain_b;
  insert into canonical_items(canonical_name,vertical,category,unit_of_measure) values
    ('Chain C','other','supplies','each') returning id into chain_c;
  insert into canonical_items(canonical_name,vertical,category,unit_of_measure) values
    ('Old Rinse','other','supplies','each') returning id into onlist_from;
  insert into canonical_items(canonical_name,vertical,category,unit_of_measure) values
    ('Listed Rinse','other','supplies','bottle') returning id into onlist_to;
  insert into inventory_items(organization_id,room_id,canonical_item_id,display_name,quantity_on_hand)
    values(o,r,onlist_to,'Listed Rinse',3) returning id into listed_target_item;
  insert into canonical_redirects(organization_id,from_canonical_item_id,to_canonical_item_id) values
    (o,merged_from,merged_to),(o,chain_a,chain_b),(o,chain_b,chain_c),(o,onlist_from,onlist_to);
  -- A product removed from this room earlier.
  insert into canonical_items(canonical_name,vertical,category,unit_of_measure) values
    ('Removed Gargle','other','supplies','each') returning id into removed_ci;
  insert into inventory_items(organization_id,room_id,canonical_item_id,display_name,quantity_on_hand,removed_at)
    values(o,r,removed_ci,'Removed Gargle',1,now()) returning id into removed_item;
  perform set_config('test.add.org',o::text,true);
  perform set_config('test.add.owner',u::text,true);
  perform set_config('test.add.staff',s::text,true);
  perform set_config('test.add.removed',m::text,true);
  perform set_config('test.add.manager',g::text,true);
  perform set_config('test.add.neighbour',bu::text,true);
  perform set_config('test.add.agent',a::text,true);
  perform set_config('test.add.camera',c::text,true);
  perform set_config('test.add.room',r::text,true);
  perform set_config('test.add.unassigned',un::text,true);
  perform set_config('test.add.mint',mint::text,true);
  perform set_config('test.add.floss',floss::text,true);
  perform set_config('test.add.listed',listed::text,true);
  perform set_config('test.add.listed_item',listed_item::text,true);
  perform set_config('test.add.merged_from',merged_from::text,true);
  perform set_config('test.add.merged_to',merged_to::text,true);
  perform set_config('test.add.chain_a',chain_a::text,true);
  perform set_config('test.add.chain_c',chain_c::text,true);
  perform set_config('test.add.onlist_from',onlist_from::text,true);
  perform set_config('test.add.listed_target_item',listed_target_item::text,true);
  perform set_config('test.add.removed_ci',removed_ci::text,true);
  perform set_config('test.add.removed_item',removed_item::text,true);
  insert into canonical_items(canonical_name,vertical,category,unit_of_measure) values
    ('Acme Gargle','other','supplies','each') returning id into gargle;
  perform set_config('test.add.gargle',gargle::text,true);
end $$;

-- A not_on_list camera reading already waiting for a person, as the gate files one
-- (camera_room_catalog_review.test.sql), inserted directly. Overrides change it.
create function public.test_add_reading(p_summary jsonb default '{}', p_pending jsonb default null,
  p_status text default 'needs_review', p_room uuid default null)
returns uuid language plpgsql as $$
declare o uuid := current_setting('test.add.org')::uuid;
  c uuid := current_setting('test.add.camera')::uuid;
  r uuid := coalesce(p_room, current_setting('test.add.room')::uuid);
  b jsonb; v_id uuid;
begin
  select bounding_box into b from zones where camera_id=c and label='Inventory area'
    order by created_at,id limit 1;
  insert into inference_results (organization_id,camera_id,agent_ref,source_room_id,captured_at,
    agent_request_id,summary,deltas,pending_deltas,status,monitoring_config_revision,source_monitoring_box)
  values(o,c,current_setting('test.add.agent')::uuid,r,now(),gen_random_uuid()::text,
    jsonb_build_object('contract','semantic-v1','event_type','product_change','semantic',
      jsonb_build_object('product',jsonb_build_object('name','Cool Mint','brand','Listerine','variant','',
        'size','','package_type','bottle'),
        'quantity',1,'quantity_basis','package_count','direction','taken',
        'model_id','sha256:'||repeat('a',64),'policy_id','sha256:'||repeat('b',64)),
      'catalog_selection',jsonb_build_object('contract','room-catalog-v1',
        'snapshot_id','sha256:'||repeat('d',64),'status','not_on_list','inventory_item_id',null),
      'review_reason','semantic_policy_not_accepted',
      'catalog_suggestion',jsonb_build_object('suggested_inventory_item_id',null,'reason','not_matched'))
      || p_summary,
    '[{"class_name":"Listerine Cool Mint","quantity":-1,"quantity_basis":"package_count"}]',
    coalesce(p_pending,'[{"source_index":0,"class_name":"Listerine Cool Mint","quantity":-1,"quantity_basis":"package_count","unit_name":"bottle"}]'::jsonb),
    p_status,public.camera_monitoring_config_revision(r,b),b) returning id into v_id;
  return v_id;
end $$;

-- The call under test, as PostgREST makes it.
create function public.test_add_call(p_result text, p_canonical text, p_name text, p_quantity integer)
returns text language sql as $$
  select format('select public.add_camera_reading_to_room(%s::uuid,%s::uuid,%s,%s)',
    coalesce(quote_literal(p_result),'null'),coalesce(quote_literal(p_canonical),'null'),
    coalesce(quote_literal(p_name),'null'),coalesce(p_quantity::text,'null'))
$$;

select set_config('test.add.r_main',public.test_add_reading()::text,true);
select set_config('test.add.r_decided',public.test_add_reading(p_status => 'rejected')::text,true);
select set_config('test.add.r_text',public.test_add_reading('{"contract":"text-v1"}')::text,true);
select set_config('test.add.r_two',public.test_add_reading(p_pending =>
  '[{"source_index":0,"class_name":"Listerine Cool Mint","quantity":-1,"unit_name":"bottle"},{"source_index":1,"class_name":"Gauze","quantity":-1}]')::text,true);
select set_config('test.add.r_resolved',public.test_add_reading(p_pending => jsonb_build_array(jsonb_build_object(
  'source_index',0,'class_name','Acme Rinse','quantity',-1,'unit_name','bottle',
  'inventory_item_id',current_setting('test.add.listed_item'))))::text,true);
select set_config('test.add.r_null_pending',public.test_add_reading()::text,true);
update inference_results set pending_deltas=null where id=current_setting('test.add.r_null_pending')::uuid;
select set_config('test.add.r_no_package',public.test_add_reading()::text,true);
update inference_results set summary=summary #- '{semantic,product,package_type}'
  where id=current_setting('test.add.r_no_package')::uuid;
select set_config('test.add.r_coverage',
  public.test_add_reading('{"review_reason":"multiple_camera_coverage"}')::text,true);

-- From here on callers are signed-in accounts, as PostgREST sees them.
select set_config('request.jwt.claim.role','',true);
update role_capabilities set granted=false where role='staff' and capability='vision.accept';
update role_capabilities set granted=false where role='manager' and capability='inventory.create';
update users set removed_at=now() where id=current_setting('test.add.removed')::uuid;

select ok(has_function_privilege('authenticated','public.add_camera_reading_to_room(uuid,uuid,text,integer)','EXECUTE'),
  'a signed-in member can call the add');
select ok(not has_function_privilege('anon','public.add_camera_reading_to_room(uuid,uuid,text,integer)','EXECUTE')
  and not has_function_privilege('service_role','public.add_camera_reading_to_room(uuid,uuid,text,integer)','EXECUTE')
  and not exists(select 1 from aclexplode((select proacl from pg_proc
    where oid='public.add_camera_reading_to_room(uuid,uuid,text,integer)'::regprocedure)) acl where acl.grantee=0),
  'anonymous callers, the service role and PUBLIC cannot: the reviewer must be a person');
select is((select prosecdef::text||'/'||array_to_string(proconfig,',') from pg_proc
    where oid='public.add_camera_reading_to_room(uuid,uuid,text,integer)'::regprocedure),
  'true/search_path=""','the add is SECURITY DEFINER and resolves nothing through the search path');

-- ---------------------------------------------------------------------------
-- The harness: another session's open stock write holds ROW EXCLUSIVE, and a
-- request for the review lock gives up after 200ms.
-- ---------------------------------------------------------------------------
select extensions.dblink_connect('add_writer',
  format('dbname=%L port=%s',current_database(),current_setting('port')));
select extensions.dblink_exec('add_writer',
  'begin; lock table public.inventory_items in row exclusive mode');
set local lock_timeout = '200ms';
select throws_ok(
  $$lock table public.inventory_items, public.item_appearances in share row exclusive mode$$,
  '55P03', null,
  'harness: the review lock cannot be granted while a stock write is open'
);

-- Arguments are refused before anything is read.
select test_set_auth_uid(current_setting('test.add.owner')::uuid);
select throws_ok(public.test_add_call(current_setting('test.add.r_main'),null,'Listerine Cool Mint',4),
  'P0001','invalid: product is required','a missing product is refused before the lock');
select throws_ok(public.test_add_call(current_setting('test.add.r_main'),current_setting('test.add.mint'),'   ',4),
  'P0001','invalid: name must be 1 to 200 characters','a blank name is refused before the lock');
select throws_ok(public.test_add_call(current_setting('test.add.r_main'),current_setting('test.add.mint'),E'\t'||U&'\00A0',4),
  'P0001','invalid: name must be 1 to 200 characters','a name of only a tab and a no-break space is refused');
select throws_ok(public.test_add_call(current_setting('test.add.r_main'),current_setting('test.add.mint'),null,4),
  'P0001','invalid: name must be 1 to 200 characters','a missing name is refused');
select throws_ok(public.test_add_call(current_setting('test.add.r_main'),current_setting('test.add.mint'),repeat('x',201),4),
  'P0001','invalid: name must be 1 to 200 characters','a name over 200 characters is refused');
select throws_ok(public.test_add_call(current_setting('test.add.r_main'),current_setting('test.add.mint'),'Listerine Cool Mint',-1),
  'P0001','invalid: count must be between 0 and 1000000','a negative shelf count is refused');
select throws_ok(public.test_add_call(current_setting('test.add.r_main'),current_setting('test.add.mint'),'Listerine Cool Mint',1000001),
  'P0001','invalid: count must be between 0 and 1000000','a shelf count past the camera limit is refused');
select throws_ok(public.test_add_call(current_setting('test.add.r_main'),current_setting('test.add.mint'),'Listerine Cool Mint',null),
  'P0001','invalid: count must be between 0 and 1000000','a missing shelf count is refused');

-- Who is asking, and about which reading, is decided before the lock.
select throws_ok(public.test_add_call(gen_random_uuid()::text,current_setting('test.add.mint'),'Listerine Cool Mint',4),
  'P0001','forbidden: result not in org','an unknown reading is refused before the lock');
select throws_ok(public.test_add_call(current_setting('test.add.r_decided'),current_setting('test.add.mint'),'Listerine Cool Mint',4),
  'P0001','conflict: result not awaiting review','a decided reading is answered as already reviewed before the lock');
select throws_ok(public.test_add_call(current_setting('test.add.r_text'),current_setting('test.add.mint'),'Listerine Cool Mint',4),
  'P0001','invalid: only a camera product reading can be added to the room','a text-v1 question is refused before the lock');
select throws_ok(public.test_add_call(current_setting('test.add.r_two'),current_setting('test.add.mint'),'Listerine Cool Mint',4),
  'P0001','invalid: only a camera product reading can be added to the room','a reading of two changes is refused');
select throws_ok(public.test_add_call(current_setting('test.add.r_resolved'),current_setting('test.add.mint'),'Listerine Cool Mint',4),
  'P0001','invalid: only a camera product reading can be added to the room','a reading already naming a room item is refused');
select throws_ok(public.test_add_call(current_setting('test.add.r_null_pending'),current_setting('test.add.mint'),'Listerine Cool Mint',4),
  'P0001','invalid: only a camera product reading can be added to the room','a reading with no proposal (NULL) is refused, not passed');
select throws_ok(public.test_add_call(current_setting('test.add.r_no_package'),current_setting('test.add.mint'),'Listerine Cool Mint',4),
  'P0001','invalid: only a camera product reading can be added to the room','a product with no package word is refused, not passed');
select throws_ok(public.test_add_call(current_setting('test.add.r_coverage'),current_setting('test.add.mint'),'Listerine Cool Mint',4),
  'P0001','conflict: camera review requires setup or a current stock check','a reading that needs setup is refused before the lock');

reset role;
select test_set_auth_uid(current_setting('test.add.staff')::uuid);
select throws_ok(public.test_add_call(current_setting('test.add.r_main'),current_setting('test.add.mint'),'Listerine Cool Mint',4),
  'P0001','forbidden: capability','a member without vision.accept is refused before the lock');
reset role;
select test_set_auth_uid(current_setting('test.add.manager')::uuid);
select throws_ok(public.test_add_call(current_setting('test.add.r_main'),current_setting('test.add.mint'),'Listerine Cool Mint',4),
  'P0001','forbidden: capability','a reviewer who cannot create items is refused before the lock');
reset role;
select test_set_auth_uid(current_setting('test.add.neighbour')::uuid);
select throws_ok(public.test_add_call(current_setting('test.add.r_main'),current_setting('test.add.mint'),'Listerine Cool Mint',4),
  'P0001','forbidden: result not in org','another organization''s reviewer is refused before the lock');
reset role;
select test_set_auth_uid(current_setting('test.add.removed')::uuid);
select throws_ok(public.test_add_call(current_setting('test.add.r_main'),current_setting('test.add.mint'),'Listerine Cool Mint',4),
  'P0001','forbidden: result not in org','a removed member, whose role still holds vision.accept, is refused before the lock');
reset role;
select test_set_auth_uid('00000000-0000-4000-8000-0000000000ad'::uuid);
select throws_ok(public.test_add_call(current_setting('test.add.r_main'),current_setting('test.add.mint'),'Listerine Cool Mint',4),
  'P0001','forbidden: capability','an account with no organization is refused before the lock');
reset role;
select set_config('request.jwt.claim.sub','',true);
select set_config('request.jwt.claims','{"role":"service_role"}',true);
select throws_ok(public.test_add_call(current_setting('test.add.r_main'),current_setting('test.add.mint'),'Listerine Cool Mint',4),
  'P0001','forbidden: capability','a service call with no person is refused before the lock');

-- An authorized add does queue for the lock, for its own five seconds.
set local lock_timeout = '15s';
select set_config('test.add.started',clock_timestamp()::text,true);
select test_set_auth_uid(current_setting('test.add.owner')::uuid);
select throws_ok(public.test_add_call(current_setting('test.add.r_main'),current_setting('test.add.mint'),'Listerine Cool Mint',4),
  '55P03',null,'an authorized add queues for the lock and gives up on its own lock timeout');
reset role;
select ok(
  clock_timestamp()-current_setting('test.add.started')::timestamptz
    between interval '4 seconds' and interval '10 seconds',
  'the add waited about five seconds, not the session''s fifteen'
);
select is((select status from inference_results where id=current_setting('test.add.r_main')::uuid),
  'needs_review','a timed-out add leaves the reading waiting');

select extensions.dblink_exec('add_writer','rollback');
select extensions.dblink_disconnect('add_writer');

-- ---------------------------------------------------------------------------
-- With the stock write finished. A reading made by the real gate, as the
-- Helper's service call files it: the product is not on the room's list.
-- ---------------------------------------------------------------------------
update role_capabilities set granted=true where role='staff' and capability='vision.accept';
select set_config('request.jwt.claim.role','service_role',true);
select set_config('request.jwt.claim.sub','',true);
select set_config('request.jwt.claims','{"role":"service_role"}',true);
select set_config('test.add.r_gate',public.test_add_reading(p_status => 'pending')::text,true);
update inference_results set summary=summary-'review_reason'-'catalog_suggestion',pending_deltas=null
  where id=current_setting('test.add.r_gate')::uuid;
select lives_ok(format('select public.apply_inference_result(%L::uuid)',current_setting('test.add.r_gate')),
  'the gate files the not-on-list reading');
select is((select status||'/'||(summary->>'review_reason')||'/'||(summary->'catalog_suggestion'->>'reason')
    ||'/'||(pending_deltas->0->>'quantity')||'/'||(pending_deltas->0->>'unit_name')
    ||'/'||(pending_deltas->0->>'class_name')||'/'||(pending_deltas->0 ? 'inventory_item_id')::text
  from inference_results where id=current_setting('test.add.r_gate')::uuid),
  'needs_review/semantic_policy_not_accepted/not_matched/-1/bottle/Listerine Cool Mint/false',
  'it waits for a person with the camera''s signed take and no room item');
select set_config('test.add.catalog_before',(select (summary->'catalog_selection')::text||(summary->'catalog_suggestion')::text
  from inference_results where id=current_setting('test.add.r_gate')::uuid),true);
select set_config('test.add.aliases_before',(select count(*)::text from org_item_aliases
  where organization_id=current_setting('test.add.org')::uuid),true);
select set_config('request.jwt.claim.role','',true);

-- The happy path.
select test_set_auth_uid(current_setting('test.add.owner')::uuid);
select set_config('test.add.item',public.add_camera_reading_to_room(
  current_setting('test.add.r_gate')::uuid,current_setting('test.add.mint')::uuid,'  Listerine Cool Mint ',4)::text,true);
reset role;
select is((select room_id::text||'/'||quantity_on_hand||'/'||unit||'/'||canonical_item_id::text||'/'||display_name
    ||'/'||(removed_at is null)::text from inventory_items where id=current_setting('test.add.item')::uuid),
  current_setting('test.add.room')||'/4/bottle/'||current_setting('test.add.mint')||'/Listerine Cool Mint/true',
  'the add creates the room row with the shelf count, the camera''s package word and the product');
select results_eq(format($$select source::text,quantity_delta from inventory_changes where inventory_item_id=%L::uuid$$,
    current_setting('test.add.item')),
  $$values ('manual',4)$$,'the shelf count is one manual, person-stated change');
select is((select count(*)::integer from inventory_changes where inference_result_id=current_setting('test.add.r_gate')::uuid),0,
  'the camera''s own change is never applied');
select is((select status||'/'||(pending_deltas is null)::text||'/'||reviewed_by::text||'/'||(reviewed_at is not null)::text
    ||'/'||(summary->>'review_resolution')||'/'||(summary->>'added_inventory_item_id')
  from inference_results where id=current_setting('test.add.r_gate')::uuid),
  'rejected/true/'||current_setting('test.add.owner')||'/true/added_to_room/'||current_setting('test.add.item'),
  'the reading closes as rejected, added to the room, naming the new row and the reviewer');
select is((select (summary->'catalog_selection')::text||(summary->'catalog_suggestion')::text
  from inference_results where id=current_setting('test.add.r_gate')::uuid),
  current_setting('test.add.catalog_before'),'the camera''s choice and its stamp are kept');
select is((select count(*)::text from org_item_aliases where organization_id=current_setting('test.add.org')::uuid),
  current_setting('test.add.aliases_before'),'adding a product teaches no alias');

-- The lost-response retry by the same person returns the first answer and writes
-- nothing, whatever count the retry carries.
select test_set_auth_uid(current_setting('test.add.owner')::uuid);
select is(public.add_camera_reading_to_room(current_setting('test.add.r_gate')::uuid,
    current_setting('test.add.mint')::uuid,'Listerine Cool Mint',9)::text,
  current_setting('test.add.item'),'a retry by the same person returns the same row');
reset role;
select is((select quantity_on_hand||'/'||(select count(*) from inventory_changes ic where ic.inventory_item_id=ii.id)
  from inventory_items ii where ii.id=current_setting('test.add.item')::uuid),'4/1',
  'the retry changes neither the count nor the ledger');
select is((select count(*)::integer from inventory_items where organization_id=current_setting('test.add.org')::uuid
  and canonical_item_id=current_setting('test.add.mint')::uuid),1,'the retry adds no second row');

-- Anyone else is told it was already reviewed.
select test_set_auth_uid(current_setting('test.add.staff')::uuid);
select throws_ok(public.test_add_call(current_setting('test.add.r_gate'),current_setting('test.add.mint'),'Listerine Cool Mint',4),
  'P0001','conflict: result not awaiting review','another reviewer is answered as already reviewed');
reset role;

-- Zero on the shelf is a real answer: the row exists and no change is written.
select set_config('test.add.r_zero',public.test_add_reading()::text,true);
select test_set_auth_uid(current_setting('test.add.owner')::uuid);
select set_config('test.add.zero_item',public.add_camera_reading_to_room(
  current_setting('test.add.r_zero')::uuid,current_setting('test.add.floss')::uuid,'Acme Floss',0)::text,true);
reset role;
select is((select quantity_on_hand||'/'||unit||'/'||(select count(*) from inventory_changes ic where ic.inventory_item_id=ii.id)
  from inventory_items ii where ii.id=current_setting('test.add.zero_item')::uuid),'0/bottle/0',
  'a shelf count of 0 creates the row and writes no change');

-- Never merge: a product already on the room's list is refused, with that row's id.
select set_config('test.add.r_dup',public.test_add_reading()::text,true);
select test_set_auth_uid(current_setting('test.add.owner')::uuid);
do $$
declare v_detail text;
begin
  perform public.add_camera_reading_to_room(current_setting('test.add.r_dup')::uuid,
    current_setting('test.add.listed')::uuid,'Acme Rinse',5);
  perform set_config('test.add.dup_error','no error',true);
exception when others then
  get stacked diagnostics v_detail = pg_exception_detail;
  perform set_config('test.add.dup_error',sqlerrm||'|'||coalesce(v_detail,''),true);
end $$;
reset role;
select is(current_setting('test.add.dup_error'),
  'conflict: product already on room list|'||current_setting('test.add.listed_item'),
  'a product already on the room''s list is refused, naming its row');
select is((select status from inference_results where id=current_setting('test.add.r_dup')::uuid),'needs_review',
  'the refused reading still waits');
select is((select quantity_on_hand from inventory_items where id=current_setting('test.add.listed_item')::uuid),7,
  'the listed row''s count is untouched');

-- Merged products: the add follows this organization's redirects to the end, and
-- the never-merge rule holds at the end of the chain.
select set_config('test.add.r_merged',public.test_add_reading()::text,true);
select set_config('test.add.r_chain',public.test_add_reading()::text,true);
select set_config('test.add.r_onlist',public.test_add_reading()::text,true);
select test_set_auth_uid(current_setting('test.add.owner')::uuid);
select set_config('test.add.merged_item',public.add_camera_reading_to_room(
  current_setting('test.add.r_merged')::uuid,current_setting('test.add.merged_from')::uuid,'Old Mouthwash',2)::text,true);
select set_config('test.add.chain_item',public.add_camera_reading_to_room(
  current_setting('test.add.r_chain')::uuid,current_setting('test.add.chain_a')::uuid,'Chain A',2)::text,true);
select throws_ok(public.test_add_call(current_setting('test.add.r_onlist'),current_setting('test.add.onlist_from'),'Old Rinse',2),
  'P0001','conflict: product already on room list','a product merged into one already on the list is refused');
reset role;
select is((select canonical_item_id::text from inventory_items where id=current_setting('test.add.merged_item')::uuid),
  current_setting('test.add.merged_to'),'a merged-away product is added as the product it was merged into');
select is((select canonical_item_id::text from inventory_items where id=current_setting('test.add.chain_item')::uuid),
  current_setting('test.add.chain_c'),'a chain of merges is followed to its end, so the writer follows none');
select is((select quantity_on_hand from inventory_items where id=current_setting('test.add.listed_target_item')::uuid),3,
  'the listed product a merge points at keeps its count');

-- A product removed from this room earlier: a fresh row, the removed one untouched.
select set_config('test.add.r_readd',public.test_add_reading()::text,true);
select test_set_auth_uid(current_setting('test.add.owner')::uuid);
select set_config('test.add.readd_item',public.add_camera_reading_to_room(
  current_setting('test.add.r_readd')::uuid,current_setting('test.add.removed_ci')::uuid,'Removed Gargle',2)::text,true);
reset role;
select isnt(current_setting('test.add.readd_item'),current_setting('test.add.removed_item'),
  'a product removed from the room is added as a new row');
select is((select (removed_at is not null)::text||'/'||quantity_on_hand from inventory_items
    where id=current_setting('test.add.removed_item')::uuid),'true/1','the removed row stays removed');
select is((select (removed_at is null)::text||'/'||quantity_on_hand from inventory_items
    where id=current_setting('test.add.readd_item')::uuid),'true/2','the new row holds the shelf count');

-- Refusals decided under the lock.
select set_config('test.add.r_unassigned',public.test_add_reading(p_room =>
  current_setting('test.add.unassigned')::uuid)::text,true);
select set_config('test.add.r_unknown_product',public.test_add_reading()::text,true);
select test_set_auth_uid(current_setting('test.add.owner')::uuid);
select throws_ok(public.test_add_call(current_setting('test.add.r_unassigned'),current_setting('test.add.mint'),'Listerine Cool Mint',4),
  'P0001','conflict: result source room unavailable','a reading filed under Unassigned has no room to add to');
select throws_ok(public.test_add_call(current_setting('test.add.r_unknown_product'),gen_random_uuid()::text,'Listerine Cool Mint',4),
  'P0001','invalid: product not found','an unknown product is refused');
reset role;
select is((select count(*)::integer from inference_results where id in (current_setting('test.add.r_unassigned')::uuid,
  current_setting('test.add.r_unknown_product')::uuid) and status='needs_review'),2,
  'readings refused under the lock still wait');

-- The stock-epoch trigger refuses approving a movement older than the room's
-- starting stock. An add closes the reading as rejected, so it is never refused
-- for that; an approval of a reading just as old still is.
select set_config('test.add.r_epoch',public.test_add_reading()::text,true);
select set_config('test.add.r_epoch_control',public.test_add_reading()::text,true);
insert into camera_stock_state(room_id,organization_id,capture_epoch)
  values(current_setting('test.add.room')::uuid,current_setting('test.add.org')::uuid,gen_random_uuid())
  on conflict(room_id) do update set capture_epoch=excluded.capture_epoch;
select test_set_auth_uid(current_setting('test.add.owner')::uuid);
select throws_ok(format('select public.approve_inference_result_items(%L::uuid,%L::jsonb)',
    current_setting('test.add.r_epoch_control'),jsonb_build_array(jsonb_build_object('source_index',0,
      'inventory_item_id',current_setting('test.add.item'),'quantity',-1))),
  'P0001','conflict: movement predates starting stock','control: approving a reading older than the starting stock is refused');
select lives_ok(public.test_add_call(current_setting('test.add.r_epoch'),current_setting('test.add.gargle'),'Acme Gargle',3),
  'adding from a reading older than the starting stock is not refused by the stock-epoch trigger');
reset role;
select is((select status||'/'||(summary->>'review_resolution') from inference_results
  where id=current_setting('test.add.r_epoch')::uuid),'rejected/added_to_room','that reading closes as added to the room');

select * from finish();
rollback;
