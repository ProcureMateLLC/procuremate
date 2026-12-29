-- Both camera review RPCs refuse a caller before they queue for the inventory
-- table lock, and a retired browser camera no longer counts as a second view of
-- its room (20261011213141).
--
-- 1. approve_inference_result and approve_inference_result_items requested
--    `lock table public.inventory_items, public.item_appearances in share row
--    exclusive mode` before any capability or organization check, so any
--    signed-in account could queue every tenant's stock writes behind it.
--    The whole-result approve_inference_result was dropped in 20261024061000;
--    its cases here duplicated the item-review ones (both wrappers made the
--    same check) and went with it.
--
--    How "before the lock" is proved. pg_locks cannot show it: throws_ok()
--    catches the refusal in a subtransaction, and Postgres releases a rolled
--    back subtransaction's locks, so a lock the old code took is gone before
--    anything can look. Instead a second session (dblink) holds ROW EXCLUSIVE
--    on inventory_items, as any in-flight stock write does, and this session
--    waits at most 200ms for a lock. A refusal decided before the LOCK TABLE
--    comes back as its own message at once; a call that queued first comes
--    back as 55P03 "canceling statement due to lock timeout" instead. Case 1
--    shows a direct request for the review lock does time out under this
--    harness, so a passing refusal cannot be vacuous. Nothing before the
--    harness may take the review lock in this session's own transaction, or
--    the second session would wait on us: the reviewable results are inserted
--    directly, and the automatic gate only runs at the end.
--
-- 2. legacy_apply counted every camera row in the room, so a retired browser
--    camera (webcam/phone) still holding its room parked every Helper reading
--    there as multiple_camera_coverage, which can only be dismissed. A paused
--    network camera still counts: it can be resumed onto the same shelf.
\i supabase/tests/setup.sql
begin;
create extension if not exists dblink with schema extensions;
select plan(18);

-- Ids live in transaction-local settings, not temp tables: a temp table becomes
-- unreadable once a test switches to `authenticated` (see 20260801_ai_credit).
do $$
declare o uuid; u uuid; b uuid; bu uuid; a uuid; c uuid; r uuid; l uuid; ci uuid; item uuid;
  s uuid := gen_random_uuid(); m uuid := gen_random_uuid();
begin
  perform set_config('request.jwt.claim.role','service_role',true);
  select org_id, user_id into o, u from test_make_camera_org('GateHardening');
  select org_id, user_id into b, bu from test_make_org('GateNeighbour');
  insert into auth.users(id,email) values
    (s,'gate-staff@example.test'),(m,'gate-removed@example.test');
  insert into users(id,organization_id,email,name,role) values
    (s,o,'gate-staff@example.test','Staff','staff'),
    (m,o,'gate-removed@example.test','Removed','manager');
  insert into locations (organization_id,name) values(o,'Building') returning id into l;
  insert into agents (organization_id,name,token_hash,status)
    values(o,'Desktop','gate-hardening-token','online') returning id into a;
  insert into cameras (organization_id,label,connection_type,status,agent_ref,needs_credentials,
    frame_egress_acknowledged_at,frame_egress_acknowledged_by)
    values(o,'Pantry','rtsp','active',a,false,now(),u) returning id into c;
  insert into rooms (organization_id,location_id,name) values(o,l,'Pantry') returning id into r;
  update public.cameras set room_id=r where id=c;
  insert into zones (organization_id,camera_id,label,bounding_box)
    values(o,c,'Inventory area','{"x":0.1,"y":0.1,"width":0.7,"height":0.8}');
  -- Retired browser cameras keep their room until someone removes them.
  insert into cameras (organization_id,label,connection_type,status,room_id) values
    (o,'Old browser camera','webcam','active',r),
    (o,'Old phone camera','phone','paused',r);
  insert into canonical_items(canonical_name,vertical,category,unit_of_measure)
    values('Acme Rice Brown 1 kg','other','supplies','bag') returning id into ci;
  insert into inventory_items(organization_id,room_id,canonical_item_id,display_name,quantity_on_hand)
    values(o,r,ci,'Acme Rice Brown 1 kg',5) returning id into item;
  perform set_config('test.gate.org',o::text,true);
  perform set_config('test.gate.owner',u::text,true);
  perform set_config('test.gate.staff',s::text,true);
  perform set_config('test.gate.removed',m::text,true);
  perform set_config('test.gate.neighbour',bu::text,true);
  perform set_config('test.gate.agent',a::text,true);
  perform set_config('test.gate.camera',c::text,true);
  perform set_config('test.gate.room',r::text,true);
  perform set_config('test.gate.item',item::text,true);
end $$;

-- One Helper reading from the Pantry camera. With p_apply it runs through the
-- automatic gate as the Helper's own service call does; without it, it is
-- filed as a reading already waiting for a person, as that gate files one when
-- no recognition policy is accepted (every organization today).
create function public.test_gate_reading(p_apply boolean, p_status text default 'needs_review')
returns uuid language plpgsql as $$
declare o uuid := current_setting('test.gate.org')::uuid;
  c uuid := current_setting('test.gate.camera')::uuid;
  r uuid := current_setting('test.gate.room')::uuid;
  b jsonb; v_id uuid;
begin
  select bounding_box into b from zones where camera_id=c and label='Inventory area'
    order by created_at,id limit 1;
  insert into inference_results (organization_id,camera_id,agent_ref,source_room_id,captured_at,
    agent_request_id,summary,deltas,pending_deltas,status,monitoring_config_revision,source_monitoring_box)
  values(o,c,current_setting('test.gate.agent')::uuid,r,now(),gen_random_uuid()::text,
    jsonb_build_object('contract','semantic-v1','event_type','product_change','semantic',
      jsonb_build_object('product',jsonb_build_object('name','Rice','brand','Acme','variant','Brown',
        'size','1 kg','package_type','bag'),
        'quantity',3,'quantity_basis','package_count','direction','added',
        'model_id','sha256:'||repeat('a',64),'policy_id','sha256:'||repeat('b',64)))
      || case when p_apply then '{}'::jsonb
         else '{"review_reason":"semantic_policy_not_accepted"}'::jsonb end,
    '[{"class_name":"Acme Rice Brown 1 kg","quantity":3,"quantity_basis":"package_count"}]',
    case when p_apply then null else
      '[{"source_index":0,"class_name":"Acme Rice Brown 1 kg","quantity":3,"quantity_basis":"package_count","unit_name":"bag"}]'::jsonb end,
    case when p_apply then 'pending' else p_status end,
    public.camera_monitoring_config_revision(r,b),b) returning id into v_id;
  if p_apply then perform public.apply_inference_result(v_id); end if;
  return v_id;
end $$;

select set_config('test.gate.result',public.test_gate_reading(false)::text,true);
select set_config('test.gate.decided',public.test_gate_reading(false,'rejected')::text,true);

-- The calls under test, built while running as the owner role.
select set_config('test.gate.items_call',format(
  'select public.approve_inference_result_items(%L::uuid,%L::jsonb)',
  current_setting('test.gate.result'),
  jsonb_build_array(jsonb_build_object('source_index',0,
    'inventory_item_id',current_setting('test.gate.item'),'quantity',3))),true);
select set_config('test.gate.random_items_call',
  'select public.approve_inference_result_items(''00000000-0000-4000-8000-0000000000cc''::uuid,''[]''::jsonb)',true);
select set_config('test.gate.decided_items_call',format(
  'select public.approve_inference_result_items(%L::uuid,''[]''::jsonb)',
  current_setting('test.gate.decided')),true);

-- From here on callers are signed-in accounts, as PostgREST sees them.
select set_config('request.jwt.claim.role','',true);
update role_capabilities set granted=false where role='staff' and capability='vision.accept';
update users set removed_at=now() where id=current_setting('test.gate.removed')::uuid;

-- ---------------------------------------------------------------------------
-- 1. The harness: another session's open stock write holds ROW EXCLUSIVE, and a
--    request for the review lock gives up after 200ms.
-- ---------------------------------------------------------------------------
select extensions.dblink_connect('gate_writer',
  format('dbname=%L port=%s',current_database(),current_setting('port')));
select extensions.dblink_exec('gate_writer',
  'begin; lock table public.inventory_items in row exclusive mode');
set local lock_timeout = '200ms';
select throws_ok(
  $$lock table public.inventory_items, public.item_appearances in share row exclusive mode$$,
  '55P03', null,
  'harness: the review lock cannot be granted while a stock write is open'
);

-- ---------------------------------------------------------------------------
-- 2-7. Every refusal is decided before the lock, with the message it had.
-- ---------------------------------------------------------------------------
select test_set_auth_uid(current_setting('test.gate.staff')::uuid);
select throws_ok(current_setting('test.gate.items_call'),'P0001','forbidden: capability',
  'a member without vision.accept is refused item review before the lock');

reset role;
select test_set_auth_uid(current_setting('test.gate.neighbour')::uuid);
select throws_ok(current_setting('test.gate.items_call'),'P0001','forbidden: result not in org',
  'another organization''s reviewer is refused item review before the lock');

reset role;
select test_set_auth_uid(current_setting('test.gate.removed')::uuid);
select throws_ok(current_setting('test.gate.items_call'),'P0001','forbidden: result not in org',
  'a removed member, whose role still holds vision.accept, is refused item review before the lock');

reset role;
select test_set_auth_uid('00000000-0000-4000-8000-0000000000aa'::uuid);
select throws_ok(current_setting('test.gate.items_call'),'P0001','forbidden: capability',
  'an account with no organization is refused item review before the lock');

reset role;
select test_set_auth_uid(current_setting('test.gate.owner')::uuid);
select throws_ok(current_setting('test.gate.random_items_call'),'P0001','forbidden: result not in org',
  'a reviewer naming an unknown result is refused item review before the lock');

-- A service call carrying no person keeps the refusal it always had.
reset role;
select set_config('request.jwt.claim.sub','',true);
select set_config('request.jwt.claims','{"role":"service_role"}',true);
select throws_ok(current_setting('test.gate.items_call'),'P0001','forbidden: capability',
  'a service call with no reviewer is refused item review before the lock');

-- ---------------------------------------------------------------------------
-- 8. A result somebody already decided keeps the exact message the web
--    relays as "Already reviewed", now without queueing.
-- ---------------------------------------------------------------------------
select test_set_auth_uid(current_setting('test.gate.owner')::uuid);
select throws_ok(current_setting('test.gate.decided_items_call'),'P0001','conflict: result not awaiting review',
  'a decided result is answered as already reviewed before the item review lock');

-- ---------------------------------------------------------------------------
-- 9-10. An authorized reviewer still waits for the lock, but for a few
--        seconds, not for as long as this session would otherwise wait.
-- ---------------------------------------------------------------------------
reset role;
set local lock_timeout = '15s';
select set_config('test.gate.started',clock_timestamp()::text,true);
select test_set_auth_uid(current_setting('test.gate.owner')::uuid);
select throws_ok(current_setting('test.gate.items_call'),'55P03',null,
  'an authorized review queues for the lock and gives up on its own lock timeout');
reset role;
select ok(
  clock_timestamp()-current_setting('test.gate.started')::timestamptz
    between interval '4 seconds' and interval '10 seconds',
  'the review waited about five seconds, not the session''s fifteen'
);

-- ---------------------------------------------------------------------------
-- 11-16. With the stock write finished, the same reviewer approves as before.
-- ---------------------------------------------------------------------------
select extensions.dblink_exec('gate_writer','rollback');
select extensions.dblink_disconnect('gate_writer');
select test_set_auth_uid(current_setting('test.gate.owner')::uuid);
select lives_ok(current_setting('test.gate.items_call'),
  'a reviewer with vision.accept in the result''s organization still approves');
reset role;
select is((select status from inference_results where id=current_setting('test.gate.result')::uuid),
  'approved','the approved reading is closed');
select is((select quantity_on_hand from inventory_items where id=current_setting('test.gate.item')::uuid),
  8,'the approval applies the reviewed count');
select is((select count(*)::integer from inventory_changes
    where inference_result_id=current_setting('test.gate.result')::uuid),
  1,'the approval writes one ledger change');
select test_set_auth_uid(current_setting('test.gate.owner')::uuid);
select throws_ok(current_setting('test.gate.items_call'),'P0001','conflict: result not awaiting review',
  'repeating the approval is answered as already reviewed');
reset role;
select is((select quantity_on_hand from inventory_items where id=current_setting('test.gate.item')::uuid),
  8,'the repeated approval changes no count');

-- ---------------------------------------------------------------------------
-- 17-18. Room coverage, through the automatic gate as the Helper's service
--        call. Retired browser cameras watch nothing; a paused network camera
--        is still a second view of the shelf.
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claim.role','service_role',true);
select set_config('request.jwt.claim.sub','',true);
select set_config('request.jwt.claims','{"role":"service_role"}',true);
select set_config('test.gate.retired_room',public.test_gate_reading(true)::text,true);
select is(
  (select summary->>'review_reason' from inference_results
    where id=current_setting('test.gate.retired_room')::uuid and status='needs_review'),
  'semantic_policy_not_accepted',
  'a retired webcam and phone in the room do not turn a Helper reading into a multi-camera card'
);

insert into cameras(organization_id,label,connection_type,status,agent_ref,room_id,
  frame_egress_acknowledged_at,frame_egress_acknowledged_by)
values(current_setting('test.gate.org')::uuid,'Second view','rtsp','paused',
  current_setting('test.gate.agent')::uuid,current_setting('test.gate.room')::uuid,
  now(),current_setting('test.gate.owner')::uuid);
select set_config('test.gate.overlap',public.test_gate_reading(true)::text,true);
select is(
  (select summary->>'review_reason' from inference_results
    where id=current_setting('test.gate.overlap')::uuid and status='needs_review'),
  'multiple_camera_coverage',
  'a paused network camera in the same room still parks the reading for review'
);

select * from finish();
rollback;
