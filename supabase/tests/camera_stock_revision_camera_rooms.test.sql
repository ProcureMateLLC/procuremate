\i supabase/tests/setup.sql
begin;
select plan(14);

do $$
declare o uuid; u uuid; l uuid;
begin
  select org_id,user_id into o,u from test_make_camera_org('revision_scope');
  perform set_config('test.revision.org',o::text,true);
  perform set_config('test.revision.owner',u::text,true);
  insert into public.locations(organization_id,name) values(o,'Revision building') returning id into l;
  insert into public.rooms(id,organization_id,location_id,name) values
    ('cc810000-0000-4000-8000-000000000001',o,l,'Without camera'),
    ('cc810000-0000-4000-8000-000000000002',o,l,'Watched shelf'),
    ('cc810000-0000-4000-8000-000000000003',o,l,'Other room');
  insert into public.agents(id,organization_id,token_hash,status) values
    ('cc820000-0000-4000-8000-000000000001',o,'synthetic-revision-agent','online');
  insert into public.cameras(id,organization_id,label,status,connection_type,agent_ref) values
    ('cc830000-0000-4000-8000-000000000001',o,'Revision camera','paused','rtsp','cc820000-0000-4000-8000-000000000001');
  insert into public.inventory_items(id,organization_id,room_id,display_name,quantity_on_hand) values
    ('cc840000-0000-4000-8000-000000000001',o,'cc810000-0000-4000-8000-000000000001','Soap',5),
    ('cc840000-0000-4000-8000-000000000002',o,'cc810000-0000-4000-8000-000000000002','Gloves',10);
end $$;

select is((select count(*) from public.camera_stock_state where organization_id=current_setting('test.revision.org')::uuid),
  0::bigint,'inserts in rooms without cameras create no revision rows');
update public.inventory_items set quantity_on_hand=6 where id='cc840000-0000-4000-8000-000000000001';
select is((select count(*) from public.camera_stock_state where room_id='cc810000-0000-4000-8000-000000000001'),
  0::bigint,'updates in rooms without cameras create no revision row');

-- A camera may have left a room; leave its existing state untouched.
insert into public.camera_stock_state(room_id,organization_id,inventory_revision)
  values('cc810000-0000-4000-8000-000000000001',current_setting('test.revision.org')::uuid,40)
  on conflict(room_id) do update set inventory_revision=40;
update public.inventory_items set quantity_on_hand=7 where id='cc840000-0000-4000-8000-000000000001';
select is((select inventory_revision from public.camera_stock_state where room_id='cc810000-0000-4000-8000-000000000001'),
  40::bigint,'an existing unwatched-room revision is not bumped');
delete from public.inventory_items where id='cc840000-0000-4000-8000-000000000001';
select is((select inventory_revision from public.camera_stock_state where room_id='cc810000-0000-4000-8000-000000000001'),
  40::bigint,'deleting unwatched stock leaves existing revision state intact');

select test_set_auth_uid(current_setting('test.revision.owner')::uuid);
select lives_ok($$select public.set_room_camera('cc810000-0000-4000-8000-000000000002','cc830000-0000-4000-8000-000000000001')$$,
  'a camera can still be assigned after untracked stock writes');
reset role;
select ok((select inventory_revision>0 from public.camera_stock_state where room_id='cc810000-0000-4000-8000-000000000002'),
  'camera assignment starts revision tracking through the existing context trigger');
insert into public.zones(organization_id,camera_id,label,bounding_box) values
  (current_setting('test.revision.org')::uuid,'cc830000-0000-4000-8000-000000000001','Inventory area','{"x":0.1,"y":0.1,"width":0.5,"height":0.5}');
select set_config('test.revision.before',(select inventory_revision::text from public.camera_stock_state where room_id='cc810000-0000-4000-8000-000000000002'),true);
insert into public.inventory_items(id,organization_id,room_id,display_name,quantity_on_hand) values
  ('cc840000-0000-4000-8000-000000000003',current_setting('test.revision.org')::uuid,'cc810000-0000-4000-8000-000000000002','Towels',2);
select is((select inventory_revision from public.camera_stock_state where room_id='cc810000-0000-4000-8000-000000000002'),
  current_setting('test.revision.before')::bigint+1,'a camera-room insert increments its revision');
update public.inventory_items set quantity_on_hand=3 where id='cc840000-0000-4000-8000-000000000003';
select is((select inventory_revision from public.camera_stock_state where room_id='cc810000-0000-4000-8000-000000000002'),
  current_setting('test.revision.before')::bigint+2,'a camera-room update increments its revision');
delete from public.inventory_items where id='cc840000-0000-4000-8000-000000000003';
select is((select inventory_revision from public.camera_stock_state where room_id='cc810000-0000-4000-8000-000000000002'),
  current_setting('test.revision.before')::bigint+3,'a camera-room delete increments its revision');
update public.inventory_items set room_id='cc810000-0000-4000-8000-000000000003' where id='cc840000-0000-4000-8000-000000000002';
select is((select inventory_revision from public.camera_stock_state where room_id='cc810000-0000-4000-8000-000000000002'),
  current_setting('test.revision.before')::bigint+4,'moving stock out still invalidates the watched room');
select is((select count(*) from public.camera_stock_state where room_id='cc810000-0000-4000-8000-000000000003'),
  0::bigint,'moving stock into an unwatched room creates no revision row');
update public.inventory_items set room_id='cc810000-0000-4000-8000-000000000002' where id='cc840000-0000-4000-8000-000000000002';
select is((select inventory_revision from public.camera_stock_state where room_id='cc810000-0000-4000-8000-000000000002'),
  current_setting('test.revision.before')::bigint+5,'moving stock back increments the watched-room revision');
select is((select count(*) from public.camera_stock_state where room_id='cc810000-0000-4000-8000-000000000003'),
  0::bigint,'moving stock out of an unwatched room creates no revision row');

select test_set_auth_uid(current_setting('test.revision.owner')::uuid);
select set_config('test.revision.ticket',public.begin_camera_stock_review('cc830000-0000-4000-8000-000000000001')->>'ticket_id',true);
reset role;
update public.inventory_items set quantity_on_hand=11 where id='cc840000-0000-4000-8000-000000000002';
select test_set_auth_uid(current_setting('test.revision.owner')::uuid);
select throws_ok(format('select public.commit_camera_stock_review(%L::uuid,%L::jsonb)',current_setting('test.revision.ticket'),
  '[{"inventory_item_id":"cc840000-0000-4000-8000-000000000002","counted_quantity":10}]'),
  'P0001','conflict: stock changed; count again','stock changes still invalidate a starting-stock ticket');
reset role;
select * from finish();
rollback;
