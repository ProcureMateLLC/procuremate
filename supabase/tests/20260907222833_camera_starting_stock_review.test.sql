\i supabase/tests/setup.sql
begin;
select plan(29);
do $$
declare
  v_org_a    uuid;
  v_owner_a  uuid;
  v_org_b    uuid;
  v_owner_b  uuid;
  v_bldg_a   uuid;
  v_room_a1  uuid;
  v_room_a2  uuid;
  v_bldg_b   uuid;
  v_room_b1  uuid;
  v_item_a1  uuid;
  v_item_a1b uuid;
  v_item_a2  uuid;
  v_item_gone uuid;
  v_item_b1  uuid;
begin
  select org_id, user_id into v_org_a, v_owner_a from test_make_camera_org('scan_commit_a');
  select org_id, user_id into v_org_b, v_owner_b from test_make_camera_org('scan_commit_b');

  insert into public.locations (organization_id, name)
    values (v_org_a, 'North shelter') returning id into v_bldg_a;
  insert into public.rooms (organization_id, location_id, name)
    values (v_org_a, v_bldg_a, 'Main stockroom') returning id into v_room_a1;
  insert into public.rooms (organization_id, location_id, name)
    values (v_org_a, v_bldg_a, 'Closet') returning id into v_room_a2;

  insert into public.locations (organization_id, name)
    values (v_org_b, 'Other shelter') returning id into v_bldg_b;
  insert into public.rooms (organization_id, location_id, name)
    values (v_org_b, v_bldg_b, 'Their stockroom') returning id into v_room_b1;

  insert into public.inventory_items (organization_id, room_id, display_name, quantity_on_hand)
    values (v_org_a, v_room_a1, 'Nitrile gloves', 10) returning id into v_item_a1;
  insert into public.inventory_items (organization_id, room_id, display_name, quantity_on_hand)
    values (v_org_a, v_room_a1, 'Bandages', 4) returning id into v_item_a1b;
  insert into public.inventory_items (organization_id, room_id, display_name, quantity_on_hand)
    values (v_org_a, v_room_a2, 'Soap', 7) returning id into v_item_a2;
  insert into public.inventory_items (organization_id, room_id, display_name, quantity_on_hand, removed_at)
    values (v_org_a, v_room_a1, 'Retired', 3, now()) returning id into v_item_gone;
  insert into public.inventory_items (organization_id, room_id, display_name, quantity_on_hand)
    values (v_org_b, v_room_b1, 'Their gloves', 99) returning id into v_item_b1;

  perform set_config('test.scan.org_a', v_org_a::text, true);
  perform set_config('test.scan.owner_a', v_owner_a::text, true);
  perform set_config('test.scan.owner_b', v_owner_b::text, true);
  perform set_config('test.scan.room_a1', v_room_a1::text, true);
  perform set_config('test.scan.room_a2', v_room_a2::text, true);
  perform set_config('test.scan.room_b1', v_room_b1::text, true);
  perform set_config('test.scan.item_a1', v_item_a1::text, true);
  perform set_config('test.scan.item_a1b', v_item_a1b::text, true);
  perform set_config('test.scan.item_a2', v_item_a2::text, true);
  perform set_config('test.scan.item_gone', v_item_gone::text, true);
  perform set_config('test.scan.item_b1', v_item_b1::text, true);
end $$;


select test_set_auth_uid(current_setting('test.scan.owner_a')::uuid);
reset role;
do $$
declare c uuid; a uuid;
begin
  insert into public.agents(organization_id, token_hash, status) values
    (current_setting('test.scan.org_a')::uuid, repeat('a',64), 'online') returning id into a;
  insert into public.cameras(organization_id, label, status, agent_ref, connection_type) values
    (current_setting('test.scan.org_a')::uuid, 'Stock camera', 'paused', a, 'rtsp') returning id into c;
  perform set_config('procuremate.camera_assignment_rpc','1',true);
  update public.cameras set room_id=current_setting('test.scan.room_a1')::uuid where id=c;
  insert into public.zones(organization_id,camera_id,label,bounding_box) values
    (current_setting('test.scan.org_a')::uuid,c,'Inventory area','{"x":0.1,"y":0.1,"width":0.5,"height":0.5}');
  perform set_config('test.stock.camera',c::text,true);
end $$;
select test_set_auth_uid(current_setting('test.scan.owner_a')::uuid);
select lives_ok(format($q$select public.begin_camera_stock_review(%L::uuid)$q$,current_setting('test.stock.camera')), 'paused camera can prepare a reviewed baseline');
select set_config('test.stock.ticket', (public.begin_camera_stock_review(current_setting('test.stock.camera')::uuid)->>'ticket_id'),true);
select set_config('test.stock.lines', jsonb_build_array(
 jsonb_build_object('inventory_item_id', current_setting('test.scan.item_a1'),'counted_quantity',1),
 jsonb_build_object('inventory_item_id', current_setting('test.scan.item_a1b'),'counted_quantity',4))::text,true);
select throws_ok(format($q$select public.commit_camera_stock_review(%L::uuid, '[]')$q$,current_setting('test.stock.ticket')), 'P0001','invalid: confirm every current item once','partial baseline cannot silently clear unobserved items');
select set_config('test.stock.receipt', public.commit_camera_stock_review(current_setting('test.stock.ticket')::uuid,current_setting('test.stock.lines')::jsonb)::text,true);
select is((select quantity_on_hand from inventory_items where id=current_setting('test.scan.item_a1')::uuid),1,'reviewed baseline uses the existing count');
select is(jsonb_array_length(current_setting('test.stock.receipt')::jsonb->'applied'),1,'one real adjustment written');
select is((public.commit_camera_stock_review(current_setting('test.stock.ticket')::uuid,current_setting('test.stock.lines')::jsonb)->>'replayed')::boolean,true,'retry returns the existing receipt');
select is((select quantity_on_hand from inventory_items where id=current_setting('test.scan.item_a1')::uuid),1,'retry cannot repeat the adjustment');
reset role;
select ok(public.camera_monitoring_config_revision(current_setting('test.scan.room_a1')::uuid,'{"x":0.1,"y":0.1,"width":0.5,"height":0.5}') like '%:stock:%','baseline changes the existing capture revision');
select test_set_auth_uid(current_setting('test.scan.owner_a')::uuid);
select lives_ok(format($q$select public.undo_inventory_change(%L::uuid)$q$,current_setting('test.stock.receipt')::jsonb->'applied'->0->>'change_id'),'baseline uses existing undo');
select is((select quantity_on_hand from inventory_items where id=current_setting('test.scan.item_a1')::uuid),10,'undo restores the previous count');
select set_config('test.stock.stale',public.begin_camera_stock_review(current_setting('test.stock.camera')::uuid)->>'ticket_id',true);
reset role;
update inventory_items set quantity_on_hand=quantity_on_hand+1 where id=current_setting('test.scan.item_a1')::uuid;
update inventory_items set quantity_on_hand=quantity_on_hand-1 where id=current_setting('test.scan.item_a1')::uuid;
select test_set_auth_uid(current_setting('test.scan.owner_a')::uuid);
select throws_ok(format($q$select public.commit_camera_stock_review(%L::uuid,%L::jsonb)$q$,current_setting('test.stock.stale'),current_setting('test.stock.lines')),'P0001','conflict: stock changed; count again','take then return still invalidates the snapshot');
select test_set_auth_uid(current_setting('test.scan.owner_b')::uuid);
select throws_ok(format($q$select public.commit_camera_stock_review(%L::uuid,%L::jsonb)$q$,current_setting('test.stock.ticket'),current_setting('test.stock.lines')),'P0001','not found: stock review','another tenant cannot replay the receipt');
select throws_ok(format($q$select public.begin_camera_stock_review(%L::uuid)$q$,current_setting('test.stock.camera')),'P0001','not found: paused camera','another tenant cannot create a snapshot');
select test_set_auth_uid(current_setting('test.scan.owner_a')::uuid);
reset role;

-- Late FIFO facts cannot be approved, including through the human review path.
select set_config('test.stock.late', gen_random_uuid()::text,true);
insert into public.inference_results(id,camera_id,organization_id,captured_at,status,source_room_id,monitoring_config_revision,pending_deltas)
values(current_setting('test.stock.late')::uuid,current_setting('test.stock.camera')::uuid,current_setting('test.scan.org_a')::uuid,now(),'needs_review',current_setting('test.scan.room_a1')::uuid,'monitoring-v1:old','[]');
select throws_ok(format($q$update public.inference_results set status='approved' where id=%L::uuid$q$,current_setting('test.stock.late')),'P0001','conflict: movement predates starting stock','late delivery cannot become an approved movement');
select test_set_auth_uid(current_setting('test.scan.owner_a')::uuid);
select throws_ok(format($q$select public.approve_inference_result_items(%L::uuid,%L::jsonb)$q$,current_setting('test.stock.late'),jsonb_build_array(jsonb_build_object('source_index',null,'inventory_item_id',current_setting('test.scan.item_a1'),'quantity',-1))::text),'P0001','conflict: movement predates starting stock','normal human approval cannot apply a pre-baseline movement');
select is((select quantity_on_hand from inventory_items where id=current_setting('test.scan.item_a1')::uuid),10,'refused human review rolls its count change back');
reset role;
update public.inference_results set status='rejected' where id=current_setting('test.stock.late')::uuid;
select test_set_auth_uid(current_setting('test.scan.owner_a')::uuid);
select set_config('test.stock.expired',public.begin_camera_stock_review(current_setting('test.stock.camera')::uuid)->>'ticket_id',true);
reset role;
update camera_stock_reviews set expires_at=now()-interval '1 second' where id=current_setting('test.stock.expired')::uuid;
select test_set_auth_uid(current_setting('test.scan.owner_a')::uuid);
select throws_ok(format($q$select public.commit_camera_stock_review(%L::uuid,%L::jsonb)$q$,current_setting('test.stock.expired'),current_setting('test.stock.lines')),'P0001','conflict: stock review expired','expired picture cannot reset counts');
select set_config('test.stock.area',public.begin_camera_stock_review(current_setting('test.stock.camera')::uuid)->>'ticket_id',true);
reset role;
update zones set bounding_box='{"x":0.2,"y":0.1,"width":0.5,"height":0.5}' where camera_id=current_setting('test.stock.camera')::uuid;
select test_set_auth_uid(current_setting('test.scan.owner_a')::uuid);
select throws_ok(format($q$select public.commit_camera_stock_review(%L::uuid,%L::jsonb)$q$,current_setting('test.stock.area'),current_setting('test.stock.lines')),'P0001','conflict: watched area changed; count again','changing the watched area invalidates the snapshot');
reset role;
update zones set bounding_box='{"x":0.1,"y":0.1,"width":0.5,"height":0.5}' where camera_id=current_setting('test.stock.camera')::uuid;
select test_set_auth_uid(current_setting('test.scan.owner_a')::uuid);
select throws_ok(format($q$select public.commit_camera_stock_review(%L::uuid,%L::jsonb)$q$,current_setting('test.stock.area'),current_setting('test.stock.lines')),'P0001','conflict: stock changed; count again','area changed away and back cannot make an old snapshot current');
select set_config('test.stock.rollback',public.begin_camera_stock_review(current_setting('test.stock.camera')::uuid)->>'ticket_id',true);
select throws_ok(format($q$select public.commit_camera_stock_review(%L::uuid,%L::jsonb)$q$,current_setting('test.stock.rollback'),jsonb_build_array(
jsonb_build_object('inventory_item_id',current_setting('test.scan.item_a1'),'counted_quantity',1),
jsonb_build_object('inventory_item_id',current_setting('test.scan.item_a1b'),'counted_quantity',-1))::text),'P0001','invalid: counted_quantity must not be negative','invalid later line aborts the whole count');
select is((select quantity_on_hand from inventory_items where id=current_setting('test.scan.item_a1')::uuid),10,'later failure rolls back the first adjustment');
select lives_ok(format($q$select public.commit_camera_stock_review(%L::uuid,%L::jsonb)$q$,current_setting('test.stock.rollback'),current_setting('test.stock.lines')),'failed attempt does not consume the ticket');
select throws_ok($q$update camera_stock_state set capture_epoch=gen_random_uuid()$q$,'42501','permission denied for table camera_stock_state','tenant cannot forge the ordering barrier');
select throws_ok($q$select * from camera_stock_reviews$q$,'42501','permission denied for table camera_stock_reviews','tenant cannot enumerate private snapshot receipts');
reset role;

select set_config('procuremate.camera_activation_rpc','1',true);
update cameras set status='active' where id=current_setting('test.stock.camera')::uuid;
select test_set_auth_uid(current_setting('test.scan.owner_a')::uuid);
select throws_ok(format($q$select public.begin_camera_stock_review(%L::uuid)$q$,current_setting('test.stock.camera')),'P0001','not found: paused camera','starting stock requires paused monitoring');
select throws_ok(format($q$select public.undo_inventory_change(%L::uuid)$q$,current_setting('test.stock.receipt')::jsonb->'applied'->0->>'change_id'),'P0001','conflict: change already undone','undo cannot be applied twice');
reset role;
select set_config('test.stock.author',gen_random_uuid()::text,true);
insert into auth.users(id,email) values(current_setting('test.stock.author')::uuid,'stock-review-author@example.test');
update camera_stock_reviews set created_by=current_setting('test.stock.author')::uuid where id=current_setting('test.stock.ticket')::uuid;
select lives_ok(format($q$delete from auth.users where id=%L::uuid$q$,current_setting('test.stock.author')),'temporary stock reviews do not block account deletion');
select is((select count(*) from camera_stock_reviews where created_by=current_setting('test.stock.author')::uuid),0::bigint,'deleting the reviewer expires their tickets');
select lives_ok(format($q$delete from public.agents where id=(select agent_ref from public.cameras where id=%L::uuid)$q$,current_setting('test.stock.camera')),'temporary stock reviews do not block removing a camera agent');
select is((select count(*) from camera_stock_reviews where camera_id=current_setting('test.stock.camera')::uuid),0::bigint,'removing an agent expires its review tickets');
select * from finish();
rollback;
