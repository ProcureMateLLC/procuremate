\i supabase/tests/setup.sql
begin;
select no_plan();

-- This test reaches the database as the public authenticated role, bypassing
-- TypeScript route gates exactly as the verified findings did.
do $$
declare
  a uuid; ao uuid; b uuid; bo uuid; staff uuid := gen_random_uuid();
  manager uuid := gen_random_uuid(); building uuid; room uuid; camera uuid;
  product uuid; other_product uuid; thread uuid;
begin
  select org_id, user_id into a, ao from test_make_camera_org('security_a');
  select org_id, user_id into b, bo from test_make_org('security_b');
  insert into auth.users(id, email) values (staff, 'security_staff@example.test'), (manager, 'security_manager@example.test');
  insert into public.users(id, organization_id, email, role) values
    (staff, a, 'security_staff@example.test', 'staff'), (manager, a, 'security_manager@example.test', 'manager');
  insert into locations(organization_id, name, address_line1) values (a, 'Security building', 'Original address') returning id into building;
  insert into rooms(organization_id, location_id, name) values (a, building, 'Security room') returning id into room;
  insert into cameras(organization_id, label, connection_type, status) values (a, 'Security camera', 'rtsp', 'paused') returning id into camera;
  insert into zones(organization_id, camera_id, label, bounding_box) values (a, camera, 'Inventory area', '{"x":0.1,"y":0.1,"width":0.5,"height":0.5}');
  insert into vendors(organization_id, name) values (a, 'Security vendor');
  insert into canonical_items(canonical_name, vertical, category) values ('Security product', 'other', 'consumable') returning id into product;
  insert into canonical_items(canonical_name, vertical, category) values ('Other security product', 'other', 'consumable') returning id into other_product;
  insert into inventory_items(organization_id, room_id, canonical_item_id, display_name) values
    (a, room, product, 'Security product'), (b, ensure_unassigned_room(b), other_product, 'Other security product');
  insert into item_identifiers(canonical_item_id, identifier_type, identifier_value, source, is_curated) values
    (product, 'mpn', 'legacy-unsafe', 'carryforward_0025', false), (product, 'mpn', 'curated-safe', 'curated', true);
  insert into chat_threads(organization_id, created_by, title) values (a, ao, 'Security thread') returning id into thread;
  insert into chat_messages(organization_id, thread_id, role, content, payload) values
    (a, thread, 'assistant', 'Server proposal', '{"type":"proposal"}');
  insert into retailer_connections(organization_id, provider, retailer, external_ref, connected_by)
    values (a, 'zinc', 'amazon', 'security-account-a', ao);
  perform set_config('test.security.org', a::text, true);
  perform set_config('test.security.owner', ao::text, true);
  perform set_config('test.security.other_org', b::text, true);
  perform set_config('test.security.other_owner', bo::text, true);
  perform set_config('test.security.staff', staff::text, true);
  perform set_config('test.security.manager', manager::text, true);
  perform set_config('test.security.building', building::text, true);
  perform set_config('test.security.room', room::text, true);
  perform set_config('test.security.camera', camera::text, true);
  perform set_config('test.security.product', product::text, true);
  perform set_config('test.security.other_product', other_product::text, true);
  perform set_config('test.security.thread', thread::text, true);
end $$;

select test_set_auth_uid(current_setting('test.security.staff')::uuid);
select throws_ok($$insert into public.users(id, organization_id, email, role)
  values (gen_random_uuid(), current_setting('test.security.org')::uuid, 'takeover@example.test', 'owner')$$,
  '42501', null, 'F2 staff cannot insert an owner membership directly');
select throws_ok($$insert into locations(organization_id, name) values (current_setting('test.security.org')::uuid, 'Injected')$$,
  '42501', null, 'F4 staff cannot insert buildings');
select results_eq($$with updated as (update locations set address_line1='Attacker' returning id) select count(*)::int from updated$$, array[0],
  'F4 staff cannot rewrite delivery addresses');
select results_eq($$with deleted as (delete from locations returning id) select count(*)::int from deleted$$, array[0],
  'F4 staff cannot delete buildings');
select throws_ok($$insert into zones(organization_id, camera_id, label, bounding_box)
  values (current_setting('test.security.org')::uuid, current_setting('test.security.camera')::uuid, 'Injected', '{}')$$,
  '42501', null, 'F7 staff cannot insert zones');
select results_eq($$with updated as (update zones set bounding_box='{}' returning id) select count(*)::int from updated$$, array[0],
  'F7 staff cannot rewrite monitoring zones');
select results_eq($$with deleted as (delete from zones returning id) select count(*)::int from deleted$$, array[0],
  'F7 staff cannot delete monitoring zones');
select throws_ok($$insert into vendors(organization_id, name) values (current_setting('test.security.org')::uuid, 'Injected')$$,
  '42501', null, 'F8 staff cannot create vendors');
select results_eq($$with updated as (update vendors set name='Attacker' returning id) select count(*)::int from updated$$, array[0],
  'F8 staff cannot rewrite vendors');
select results_eq($$with deleted as (delete from vendors returning id) select count(*)::int from deleted$$, array[0],
  'F8 staff cannot delete vendors');

select throws_ok(command, '42501', null, 'F6/F21 staff cannot invoke ' || label)
from (values
  ('create_building', $$select create_building('Injected')$$),
  ('create_room', $$select create_room('Injected')$$),
  ('rename_building', $$select rename_building(current_setting('test.security.building')::uuid, 'Injected')$$),
  ('rename_room', $$select rename_room(current_setting('test.security.room')::uuid, 'Injected')$$),
  ('delete_building', $$select delete_building(current_setting('test.security.building')::uuid)$$),
  ('move_room_to_building', $$select move_room_to_building(current_setting('test.security.room')::uuid, current_setting('test.security.building')::uuid)$$)
) as operations(label, command);
-- F24's legacy room-QR RPCs, reorder_buildings/reorder_rooms (F6) and
-- retailer_connection_upsert (F10) were dropped in 20261101141100;
-- 20261101141100_schema_hygiene.test.sql asserts they no longer exist.
select throws_ok($$insert into camera_events(camera_id, organization_id, triggered_at) values
  (current_setting('test.security.camera')::uuid, current_setting('test.security.org')::uuid, now())$$,
  '42501', null, 'F23 obsolete direct camera-event inserts are denied');
select throws_ok($$update camera_events set snapshot_url='https://attacker.example/'$$,
  '42501', null, 'F23 direct preview URL edits are denied');
select ok(has_column_privilege('authenticated', 'public.camera_events', 'status', 'UPDATE'),
  'F23 supported review status updates remain granted');

-- Tenant-captured identifiers are private even when the caller labels them curated.
select lives_ok($$select upsert_item_identifier(current_setting('test.security.product')::uuid, 'mpn', 'tenant-code', null, 'curated')$$,
  'F15 staff may capture identifiers for their own inventory');
select is((select organization_id from item_identifiers where identifier_value='tenant-code'), current_setting('test.security.org')::uuid,
  'F15 tenant input always gets the caller organization');
select is((select count(*)::int from item_identifiers where identifier_value='legacy-unsafe'), 0,
  'F15 legacy global rows without trusted provenance are quarantined');
select is((select count(*)::int from item_identifiers where identifier_value='curated-safe'), 1,
  'F15 deliberately curated global rows remain visible');
select throws_ok($$select upsert_item_identifier(current_setting('test.security.other_product')::uuid, 'mpn', 'foreign-code')$$,
  '42501', null, 'F15 cannot attach identifiers to another organization product');
select throws_ok($$update item_identifiers set is_curated=true$$, '42501', null,
  'F15 callers cannot mark their own identifiers curated');

-- Management writes still work, including the existing room/building RPCs.
reset role;
select test_set_auth_uid(current_setting('test.security.manager')::uuid);
select lives_ok($$update locations set address_line1='Manager address' where id=current_setting('test.security.building')::uuid$$,
  'F4 manager retains delivery-address updates');
select is((select address_line1 from locations where id=current_setting('test.security.building')::uuid), 'Manager address',
  'F4 manager address update reached the row');
select lives_ok($$update zones set label='Managed area'$$, 'F7 manager may update zones');
select lives_ok($$update vendors set name='Managed vendor'$$, 'F8 manager may update vendors');
select lives_ok($$select rename_room(current_setting('test.security.room')::uuid, 'Managed room')$$, 'F6 manager may rename rooms');
select lives_ok($$select create_room('New managed room', current_setting('test.security.building')::uuid)$$, 'F21 manager may create rooms');
select throws_ok($$select external_ref from retailer_connections$$, '42501', null,
  'F11 account handles are not exposed through direct table reads');
select is((select count(id)::int from retailer_connections), 1, 'F11 safe connection status remains readable');

reset role;
select test_set_auth_uid(current_setting('test.security.owner')::uuid);
select throws_ok($$insert into chat_messages(organization_id, thread_id, role, content) values
  (current_setting('test.security.org')::uuid, current_setting('test.security.thread')::uuid, 'assistant', 'Forged')$$,
  '42501', null, 'F25 even a thread owner cannot forge an assistant message');
select throws_ok($$update chat_messages set payload='{}'$$, '42501', null,
  'F25 thread owner cannot modify server proposals/receipts');
select throws_ok($$delete from chat_messages$$, '42501', null,
  'F25 thread owner cannot delete a receipt to replay a proposal');
select is((select count(*)::int from chat_messages), 1, 'F25 message reads remain available to the author');

reset role;
select test_set_auth_uid(current_setting('test.security.other_owner')::uuid);
select is((select count(*)::int from item_identifiers where identifier_value='tenant-code'), 0,
  'F15 another tenant cannot read the captured code');
select lives_ok($$select upsert_item_identifier(current_setting('test.security.other_product')::uuid, 'mpn', 'tenant-code')$$,
  'F15 another tenant may independently learn the same code');

reset role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
set local role service_role;
select lives_ok($$select retailer_connection_upsert_for_org(current_setting('test.security.org')::uuid,
  current_setting('test.security.owner')::uuid, 'zinc', 'amazon', 'security-account-a')$$,
  'F10 verified server account writes remain available');
select throws_ok($$select retailer_connection_upsert_for_org(current_setting('test.security.other_org')::uuid,
  current_setting('test.security.other_owner')::uuid, 'zinc', 'amazon', 'security-account-a')$$,
  '42501', null, 'F10 service writer rejects a handle belonging to another tenant');
select throws_ok($$select retailer_connection_upsert_for_org(current_setting('test.security.org')::uuid,
  current_setting('test.security.staff')::uuid, 'zinc', 'amazon', 'security-account-new')$$,
  '42501', null, 'F10 server writer rejects a staff actor');

reset role;
-- The CI stub does not own Storage grants. Set its real access envelope here
-- so these are policy execution tests, not only catalog-expression assertions.
alter table storage.objects enable row level security;
grant usage on schema storage to authenticated;
grant select, insert, update, delete on storage.objects to authenticated;
insert into storage.objects(bucket_id, name, owner_id) values
  ('chat-attachments', 'org/' || current_setting('test.security.org') || '/' || current_setting('test.security.owner') || '_private.pdf', current_setting('test.security.owner')),
  ('chat-attachments', 'org/' || current_setting('test.security.org') || '/legacy-owner.pdf', current_setting('test.security.owner')),
  ('chat-attachments', 'org/' || current_setting('test.security.org') || '/legacy-unknown.pdf', null);
select test_set_auth_uid(current_setting('test.security.staff')::uuid);
select is((select count(*)::int from storage.objects where bucket_id='chat-attachments'), 0,
  'F5 a peer cannot list new or legacy private attachments');
select throws_ok($$insert into storage.objects(bucket_id, name) values ('chat-attachments',
  'org/' || current_setting('test.security.org') || '/' || current_setting('test.security.owner') || '_injected.pdf')$$,
  '42501', null, 'F5 a peer cannot upload into another user folder');
reset role;
select test_set_auth_uid(current_setting('test.security.owner')::uuid);
select is((select count(*)::int from storage.objects where bucket_id='chat-attachments'), 2,
  'F5 owner retains new-key and known-uploader legacy attachments, unknown owner fails closed');
select lives_ok($$insert into storage.objects(bucket_id, name, owner_id) values ('chat-attachments',
  'org/' || current_setting('test.security.org') || '/' || current_setting('test.security.owner') || '_new.pdf', current_setting('test.security.owner'))$$,
  'F5 owner can upload in own folder');

select * from finish();
rollback;
