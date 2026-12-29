\i supabase/tests/setup.sql
begin;
select no_plan();

do $$ declare o uuid; u uuid; other_o uuid; other_u uuid; l uuid; other_l uuid;
begin
  perform set_config('request.jwt.claim.role','service_role',true);
  select org_id,user_id into o,u from test_make_camera_org('many_cameras');
  select org_id,user_id into other_o,other_u from test_make_camera_org('many_cameras_other');
  perform set_config('test.many.org',o::text,true);
  perform set_config('test.many.owner',u::text,true);
  perform set_config('test.many.other_owner',other_u::text,true);
  insert into locations(organization_id,name) values(o,'Building') returning id into l;
  insert into locations(organization_id,name) values(other_o,'Other building') returning id into other_l;
  insert into rooms(id,organization_id,location_id,name) values
    ('d5100000-0000-4000-8000-000000000001',o,l,'Pantry'),
    ('d5100000-0000-4000-8000-000000000002',o,l,'Store'),
    ('d5100000-0000-4000-8000-000000000003',o,l,'Receiving'),
    ('d5100000-0000-4000-8000-000000000004',other_o,other_l,'Other pantry');
  insert into agents(id,organization_id,token_hash,status) values
    ('d5200000-0000-4000-8000-000000000001',o,'many-camera-agent','online');
  insert into cameras(id,organization_id,label,status,connection_type,agent_ref,
    frame_egress_acknowledged_at,frame_egress_acknowledged_by)
    select id,o,'Legacy name','paused','rtsp','d5200000-0000-4000-8000-000000000001',now(),u
      from unnest(array['d5300000-0000-4000-8000-000000000001'::uuid,
        'd5300000-0000-4000-8000-000000000002','d5300000-0000-4000-8000-000000000003']) id;
  insert into inventory_items(id,organization_id,room_id,display_name,quantity_on_hand) values
    ('d5400000-0000-4000-8000-000000000001',o,'d5100000-0000-4000-8000-000000000001','Rice',4);
  insert into zones(organization_id,camera_id,label,bounding_box)
    select o,id,'Inventory area','{"x":0,"y":0,"width":0.5,"height":0.5}'::jsonb
    from cameras where organization_id=o;
end $$;

select has_column('public','cameras','room_id','camera owns its single room assignment');
select hasnt_column('public','rooms','camera_id','no competing legacy assignment field remains');
select function_privs_are('public','detach_camera_from_room',array['uuid','uuid'],'anon',array[]::name[],
  'anonymous callers cannot detach a camera');
select set_config('request.jwt.claim.role','authenticated',true);
select test_set_auth_uid(current_setting('test.many.owner')::uuid);
select lives_ok($$select set_room_camera('d5100000-0000-4000-8000-000000000001','d5300000-0000-4000-8000-000000000001')$$,
  'first camera attaches');
select throws_ok($$select set_room_camera('d5100000-0000-4000-8000-000000000001','d5300000-0000-4000-8000-000000000002')$$,
  'P0001','conflict: Pantry already has a camera. Replace it or choose another room.',
  'a second network camera cannot join a room until cross-camera identity exists (PM-554)');
-- A room assigned two cameras before 20261018190000 keeps working; build one directly.
reset role;
select set_config('request.jwt.claim.role','service_role',true);
update cameras set room_id='d5100000-0000-4000-8000-000000000001'
  where id='d5300000-0000-4000-8000-000000000002';
select set_config('request.jwt.claim.role','authenticated',true);
select test_set_auth_uid(current_setting('test.many.owner')::uuid);
select is((select count(*)::integer from cameras where room_id='d5100000-0000-4000-8000-000000000001'),2,
  'a room that already held two cameras keeps both');
select throws_ok($$select set_room_camera('d5100000-0000-4000-8000-000000000001',null)$$,
  'P0001','invalid: choose the camera to detach','ambiguous clearing cannot detach all cameras');
select throws_ok($$update cameras set room_id='d5100000-0000-4000-8000-000000000002'
  where id='d5300000-0000-4000-8000-000000000001'$$,
  'P0001','forbidden: camera assignment must use the camera setup workflow','successful RPC leaves no direct-write bypass');
select throws_ok($$select set_room_camera('d5100000-0000-4000-8000-000000000003','d5300000-0000-4000-8000-000000000001')$$,
  'P0001','forbidden: a camera cannot be assigned to a reserved room','reserved room remains protected');
select throws_ok($$select set_room_camera('d5100000-0000-4000-8000-000000000004','d5300000-0000-4000-8000-000000000001')$$,
  'P0001','forbidden: room not found in org','assignment rejects another tenant');
select throws_ok($$select detach_camera_from_room('d5300000-0000-4000-8000-000000000001','d5100000-0000-4000-8000-000000000002')$$,
  'P0001','conflict: camera assignment changed; retry','detach requires the current expected room');
select lives_ok($$select detach_camera_from_room('d5300000-0000-4000-8000-000000000001','d5100000-0000-4000-8000-000000000001')$$,
  'explicit detach removes just that camera');
select is((select room_id from cameras where id='d5300000-0000-4000-8000-000000000002'),
  'd5100000-0000-4000-8000-000000000001'::uuid,'detachment leaves the sibling assigned');
select throws_ok($$select set_room_camera('d5100000-0000-4000-8000-000000000001','d5300000-0000-4000-8000-000000000001')$$,
  'P0001','conflict: Pantry already has a camera. Replace it or choose another room.',
  'a detached camera cannot rejoin a room that kept another camera');
select lives_ok($$select set_room_camera('d5100000-0000-4000-8000-000000000002','d5300000-0000-4000-8000-000000000001')$$,
  'a detached camera can join an empty room');

reset role;
select set_config('request.jwt.claim.role','service_role',true);
update cameras set room_id='d5100000-0000-4000-8000-000000000001'
  where id='d5300000-0000-4000-8000-000000000001';
select set_config('request.jwt.claim.role','service_role',true);
select throws_ok($$update cameras set room_id='d5100000-0000-4000-8000-000000000004'
  where id='d5300000-0000-4000-8000-000000000001'$$,'23503',null,
  'composite foreign key blocks cross-tenant assignment even for service role');
insert into inference_results(id,organization_id,camera_id,source_room_id,status,captured_at,pending_deltas)
 values('d5500000-0000-4000-8000-000000000001',current_setting('test.many.org')::uuid,
   'd5300000-0000-4000-8000-000000000002','d5100000-0000-4000-8000-000000000001','needs_review',now(),'[]');
select set_config('request.jwt.claim.role','authenticated',true);
select test_set_auth_uid(current_setting('test.many.owner')::uuid);
select throws_ok($$select begin_camera_stock_review('d5300000-0000-4000-8000-000000000001')$$,
  'P0001','conflict: review pending movements first','sibling pending movement blocks a room-wide baseline');
reset role;
delete from inference_results where id='d5500000-0000-4000-8000-000000000001';
select test_set_auth_uid(current_setting('test.many.owner')::uuid);
select set_config('test.many.ticket',begin_camera_stock_review('d5300000-0000-4000-8000-000000000001')->>'ticket_id',true);
select set_config('test.many.lines','[{"inventory_item_id":"d5400000-0000-4000-8000-000000000001","counted_quantity":4}]',true);
reset role;
select set_config('request.jwt.claim.role','service_role',true);
insert into inference_results(id,organization_id,camera_id,source_room_id,status,captured_at,pending_deltas)
 values('d5500000-0000-4000-8000-000000000002',current_setting('test.many.org')::uuid,
   'd5300000-0000-4000-8000-000000000002','d5100000-0000-4000-8000-000000000001','needs_review',now(),'[]');
select set_config('request.jwt.claim.role','authenticated',true);
select test_set_auth_uid(current_setting('test.many.owner')::uuid);
select is((commit_camera_stock_review(current_setting('test.many.ticket')::uuid,current_setting('test.many.lines')::jsonb)->>'closed_readings')::int,1,'commit closes a sibling reading that arrived during the count');
select is((select status from inference_results where id='d5500000-0000-4000-8000-000000000002'),'rejected','the sibling reading is closed');
reset role;
delete from inference_results where id='d5500000-0000-4000-8000-000000000002';
select test_set_auth_uid(current_setting('test.many.owner')::uuid);
select set_config('test.many.ticket2',begin_camera_stock_review('d5300000-0000-4000-8000-000000000001')->>'ticket_id',true);
reset role;
update zones set bounding_box='{"x":0.1,"y":0,"width":0.5,"height":0.5}'
 where camera_id='d5300000-0000-4000-8000-000000000002';
select test_set_auth_uid(current_setting('test.many.owner')::uuid);
select throws_ok(format('select commit_camera_stock_review(%L::uuid,%L::jsonb)',current_setting('test.many.ticket2'),current_setting('test.many.lines')),
  'P0001','conflict: stock changed; count again','sibling watched-area edit invalidates the room baseline');
select throws_ok($$select replace_camera_for_room('d5300000-0000-4000-8000-000000000003',
  'd5100000-0000-4000-8000-000000000001','Compatibility',true,'d5300000-0000-4000-8000-000000000001')$$,
  'P0001','conflict: Pantry already has a camera. Replace it or choose another room.',
  'replacing one of two cameras would still leave two, so it is refused');
select is((select room_id from cameras where id='d5300000-0000-4000-8000-000000000001'),
  'd5100000-0000-4000-8000-000000000001'::uuid,'the refused replacement leaves the chosen camera in place');
select lives_ok($$select detach_camera_from_room('d5300000-0000-4000-8000-000000000002','d5100000-0000-4000-8000-000000000001')$$,
  'the other camera is detached first');
select lives_ok($$select replace_camera_for_room('d5300000-0000-4000-8000-000000000003',
  'd5100000-0000-4000-8000-000000000001','Compatibility',true,'d5300000-0000-4000-8000-000000000001')$$,
  'explicit replacement still replaces the chosen camera');
select is((select room_id from cameras where id='d5300000-0000-4000-8000-000000000001'),null::uuid,'only replaced camera is detached');
select is((select room_id from cameras where id='d5300000-0000-4000-8000-000000000003'),
  'd5100000-0000-4000-8000-000000000001'::uuid,'the replacement camera takes the room');
select lives_ok($$select replace_camera_for_room('d5300000-0000-4000-8000-000000000003',
  'd5100000-0000-4000-8000-000000000001','Compatibility',true,'d5300000-0000-4000-8000-000000000001')$$,
  'lost response retry does not remove either surviving camera');
select lives_ok($$select delete_room('d5100000-0000-4000-8000-000000000001')$$,'room deletion detaches all its cameras');
select is((select count(*)::integer from cameras where room_id='d5100000-0000-4000-8000-000000000001'),0,
  'deleted room has no remaining assignments');
select is((select count(*)::integer from cameras where id in ('d5300000-0000-4000-8000-000000000002','d5300000-0000-4000-8000-000000000003') and status='paused'),2,
  'room deletion pauses every formerly assigned camera');
select * from finish();
rollback;
