-- PM-363 — recipient addressing guards on room_qr_request_stock (the 8-arg writer).
-- A guest picks a recipient id, but p_org comes from the signed grant, so the RPC must
-- REJECT any recipient outside that org (a cross-org address is the P0 leak to prevent),
-- and a person-address must persist a fallback building when one can be resolved.
\i supabase/tests/setup.sql
begin;
select plan(4);

-- Org A (with a hub + satellite building and a scannable satellite room) and a separate
-- org B whose user + building are the "outside the org" recipients A must refuse.
do $$
declare
  v_orgA uuid; v_userA uuid; v_orgB uuid; v_userB uuid;
  v_hub uuid; v_sat uuid; v_satroom uuid; v_bldgB uuid;
begin
  select org_id, user_id into v_orgA, v_userA from test_make_org('RcptA');
  select org_id, user_id into v_orgB, v_userB from test_make_org('RcptB');
  insert into locations(organization_id, name) values (v_orgA, 'Hub') returning id into v_hub;
  insert into locations(organization_id, name) values (v_orgA, 'Sat') returning id into v_sat;
  insert into rooms(organization_id, location_id, name, qr_enabled)
    values (v_orgA, v_sat, 'SCloset', true) returning id into v_satroom;
  insert into locations(organization_id, name) values (v_orgB, 'B-Building') returning id into v_bldgB;
  update organizations set hub_location_id = v_hub where id = v_orgA;
  -- Give A's user a home building so a person-address resolves to a real fallback.
  update users set home_location_id = v_sat where id = v_userA;

  perform set_config('request.jwt.claim.role', 'service_role', true);
  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('test.orgA', v_orgA::text, false);
  perform set_config('test.satroom', v_satroom::text, false);
  perform set_config('test.userA', v_userA::text, false);
  perform set_config('test.userB', v_userB::text, false);
  perform set_config('test.bldgB', v_bldgB::text, false);
  perform set_config('test.sat', v_sat::text, false);
end $$;

-- (a) a recipient USER from another org is refused.
select throws_ok(
  format(
    $q$select room_qr_request_stock(%L::uuid, %L::uuid, null, 'Soap', 5, 'Maria', %L::uuid, null)$q$,
    current_setting('test.orgA'), current_setting('test.satroom'), current_setting('test.userB')
  ),
  'P0001',
  'invalid: recipient is not a member of this organisation',
  '(a) a cross-org recipient person is rejected'
);

-- (b) a recipient BUILDING from another org is refused.
select throws_ok(
  format(
    $q$select room_qr_request_stock(%L::uuid, %L::uuid, null, 'Soap', 5, 'Maria', null, %L::uuid)$q$,
    current_setting('test.orgA'), current_setting('test.satroom'), current_setting('test.bldgB')
  ),
  'P0001',
  'invalid: recipient building is not in this organisation',
  '(b) a cross-org recipient building is rejected'
);

-- (c) a valid in-org person address succeeds and (d) persists their home as the fallback building.
do $$
declare v_req uuid;
begin
  perform set_config('request.jwt.claim.role', 'service_role', true);
  perform set_config('request.jwt.claim.sub', '', true);
  v_req := room_qr_request_stock(
    current_setting('test.orgA')::uuid, current_setting('test.satroom')::uuid,
    null, 'Soap', 5, 'Maria', current_setting('test.userA')::uuid, null);
  perform set_config('test.req', v_req::text, false);
end $$;

select is(
  (select recipient_user_id from stock_requests where id = current_setting('test.req')::uuid),
  current_setting('test.userA')::uuid,
  '(c) an in-org person address is recorded'
);
select is(
  (select recipient_location_id from stock_requests where id = current_setting('test.req')::uuid),
  current_setting('test.sat')::uuid,
  '(d) a person address carries their home building as the fallback'
);

select * from finish();
rollback;
