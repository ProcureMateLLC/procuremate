\i supabase/tests/setup.sql
begin;
select plan(21);

-- ---- Presence ----
select has_type('request_status_t', 'request_status_t enum exists');
select has_column('public', 'stock_requests', 'fulfilling_location_id', 'fulfilling_location_id column');
select has_column('public', 'stock_requests', 'denial_reason', 'denial_reason column');
select has_column('public', 'stock_requests', 'received_quantity', 'received_quantity column');
select has_column('public', 'organizations', 'hub_location_id', 'organizations.hub_location_id');
select has_column('public', 'users', 'home_location_id', 'users.home_location_id');
select has_function('public', 'approve_request', ARRAY['uuid'], 'approve_request present');
select has_function('public', 'deny_request', ARRAY['uuid','text'], 'deny_request present');
select has_function('public', 'receive_request',
  ARRAY['uuid','uuid','uuid','integer','text','uuid'], 'receive_request present');

-- ---- Privileges: guests can never approve/deny; those are authenticated-only.
--      The guest-grant RPCs are service-role only.
select ok(has_function_privilege('authenticated',
  'public.approve_request(uuid)', 'EXECUTE'), 'authenticated may approve');
select ok(not has_function_privilege('anon',
  'public.approve_request(uuid)', 'EXECUTE'), 'anon may NOT approve');
select ok(not has_function_privilege('authenticated',
  'public.receive_request(uuid,uuid,uuid,integer,text,uuid)', 'EXECUTE'),
  'receive_request is service-role only (not authenticated)');

-- ---- Lifecycle behavior: counts settle on RECEIPT, not on approve/send ----
do $$
declare
  v_org uuid; v_user uuid; v_hub uuid; v_sat uuid; v_hubroom uuid; v_satroom uuid;
  v_can uuid; v_hubitem uuid; v_satitem uuid; v_req uuid;
begin
  select org_id, user_id into v_org, v_user from test_make_org('ReqLifecycle');
  insert into locations(organization_id,name) values(v_org,'Hub') returning id into v_hub;
  insert into locations(organization_id,name) values(v_org,'Sat') returning id into v_sat;
  insert into rooms(organization_id,location_id,name,qr_enabled) values(v_org,v_hub,'HStore',true) returning id into v_hubroom;
  insert into rooms(organization_id,location_id,name,qr_enabled) values(v_org,v_sat,'SCloset',true) returning id into v_satroom;
  insert into canonical_items(canonical_name,vertical,category) values('ReqSoap','other','consumable') returning id into v_can;
  insert into inventory_items(organization_id,canonical_item_id,display_name,room_id,quantity_on_hand,source_breakdown)
    values(v_org,v_can,'Soap',v_hubroom,10,'{}'::jsonb) returning id into v_hubitem;
  insert into inventory_items(organization_id,canonical_item_id,display_name,room_id,quantity_on_hand,source_breakdown)
    values(v_org,v_can,'Soap',v_satroom,0,'{}'::jsonb) returning id into v_satitem;
  update organizations set hub_location_id = v_hub where id = v_org;
  create temporary table _rq (org uuid, satroom uuid, req uuid, hubitem uuid, satitem uuid) on commit drop;

  perform set_config('request.jwt.claim.role', 'service_role', true);
  perform set_config('request.jwt.claim.sub', '', true);
  v_req := room_qr_request_stock(v_org, v_satroom, v_can, 'Soap', 5, 'Maria');
  insert into _rq values (v_org, v_satroom, v_req, v_hubitem, v_satitem);

  perform set_config('request.jwt.claim.sub', v_user::text, true);
  perform set_config('request.jwt.claim.role', 'authenticated', true);
  perform approve_request(v_req);
  perform mark_request_sent(v_req);
end $$;

-- After approve + send, no stock has moved.
select is((select quantity_on_hand from inventory_items where id=(select hubitem from _rq)), 10,
  'hub unchanged after approve + send (no move before receipt)');
select is((select status::text from stock_requests where id=(select req from _rq)), 'in_transit',
  'request is in_transit after send');

-- Receive 5 → the move executes now.
do $$ begin
  perform set_config('request.jwt.claim.role', 'service_role', true);
  perform set_config('request.jwt.claim.sub', '', true);
  perform receive_request((select org from _rq), (select satroom from _rq), (select req from _rq), 5, 'Maria', null);
end $$;
select is((select quantity_on_hand from inventory_items where id=(select hubitem from _rq)), 5,
  'hub 10 -> 5 on receipt');
select is((select quantity_on_hand from inventory_items where id=(select satitem from _rq)), 5,
  'satellite 0 -> 5 on receipt');
select is((select status::text from stock_requests where id=(select req from _rq)), 'received',
  'request received, with a transfer behind it');

-- ---- Guards: cross-org approval (P0 isolation), double-tap, over-receipt clamp (P0 counts)
do $$
declare
  v_orgA uuid; v_userA uuid; v_orgB uuid; v_userB uuid;
  v_hub uuid; v_sat uuid; v_hubroom uuid; v_satroom uuid; v_can uuid; v_hubitem uuid; v_satitem uuid;
  v_req uuid; v_crossorg_blocked bool := false; v_double_blocked bool := false;
  v_hub_after_over int; v_recv_qty int;
begin
  select org_id, user_id into v_orgA, v_userA from test_make_org('ReqGuardsA');
  select org_id, user_id into v_orgB, v_userB from test_make_org('ReqGuardsB');
  insert into locations(organization_id,name) values(v_orgA,'Hub') returning id into v_hub;
  insert into locations(organization_id,name) values(v_orgA,'Sat') returning id into v_sat;
  insert into rooms(organization_id,location_id,name,qr_enabled) values(v_orgA,v_hub,'H',true) returning id into v_hubroom;
  insert into rooms(organization_id,location_id,name,qr_enabled) values(v_orgA,v_sat,'S',true) returning id into v_satroom;
  insert into canonical_items(canonical_name,vertical,category) values('GuardSoap','other','consumable') returning id into v_can;
  insert into inventory_items(organization_id,canonical_item_id,display_name,room_id,quantity_on_hand,source_breakdown)
    values(v_orgA,v_can,'Soap',v_hubroom,10,'{}'::jsonb) returning id into v_hubitem;
  insert into inventory_items(organization_id,canonical_item_id,display_name,room_id,quantity_on_hand,source_breakdown)
    values(v_orgA,v_can,'Soap',v_satroom,0,'{}'::jsonb) returning id into v_satitem;
  update organizations set hub_location_id=v_hub where id=v_orgA;

  perform set_config('request.jwt.claim.role','service_role',true);
  perform set_config('request.jwt.claim.sub','',true);
  v_req := room_qr_request_stock(v_orgA, v_satroom, v_can, 'Soap', 5, 'Maria');

  -- Org B's user must not be able to approve org A's request (looks like 'not found').
  perform set_config('request.jwt.claim.sub', v_userB::text, true);
  perform set_config('request.jwt.claim.role','authenticated',true);
  begin perform approve_request(v_req); exception when others then v_crossorg_blocked := true; end;

  -- Approve as org A's user, then a SECOND approve must be refused (no double-move).
  perform set_config('request.jwt.claim.sub', v_userA::text, true);
  perform approve_request(v_req);
  begin perform approve_request(v_req); exception when others then v_double_blocked := true; end;

  -- Over-receipt: send, then confirm 999 — clamps to the 5 requested, hub 10 -> 5 (no drain).
  perform mark_request_sent(v_req);
  perform set_config('request.jwt.claim.role','service_role',true);
  perform set_config('request.jwt.claim.sub','',true);
  perform receive_request(v_orgA, v_satroom, v_req, 999, 'Maria', null);
  select quantity_on_hand into v_hub_after_over from inventory_items where id=v_hubitem;
  select received_quantity into v_recv_qty from stock_requests where id=v_req;

  create temporary table _g (k text, b bool, n int) on commit drop;
  insert into _g values ('crossorg', v_crossorg_blocked, null), ('double', v_double_blocked, null),
    ('hub_after_over', null, v_hub_after_over), ('recv_qty', null, v_recv_qty);
end $$;

select ok((select b from _g where k='crossorg'), 'org B cannot approve org A''s request');
select ok((select b from _g where k='double'), 'a second approve on an approved request is refused');
select is((select n from _g where k='hub_after_over'), 5, 'over-receipt (999) moves only the 5 requested (hub 10 -> 5)');
select is((select n from _g where k='recv_qty'), 5, 'received_quantity is clamped to the requested 5');

select * from finish();
rollback;
