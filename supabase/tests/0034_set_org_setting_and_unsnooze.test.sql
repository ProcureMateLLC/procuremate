\i supabase/tests/setup.sql
begin;
select plan(10);

-- ---------------------------------------------------------------------------
-- set_org_setting
-- ---------------------------------------------------------------------------
select has_function('public', 'set_org_setting', array['text', 'jsonb'],
  'set_org_setting(text, jsonb) function exists');

-- Fixture setup (runs as postgres — bypasses RLS for direct seed inserts).
do $$
declare
  v_org_acme   uuid;
  v_user_acme  uuid;
  v_org_beta   uuid;
  v_user_beta  uuid;
  v_canonical  uuid;
  v_item       uuid;
  v_vendor     uuid;
begin
  select org_id, user_id into v_org_acme, v_user_acme from test_make_org('acme');
  select org_id, user_id into v_org_beta, v_user_beta from test_make_org('beta');

  -- Beta fixtures for the unsnooze tests later
  insert into canonical_items (canonical_name, vertical, category)
    values ('Test Gloves', 'other', 'consumable') returning id into v_canonical;
  insert into inventory_items (organization_id, canonical_item_id, display_name, quantity_on_hand)
    values (v_org_beta, v_canonical, 'Test Gloves', 5) returning id into v_item;
  insert into vendors (organization_id, name) values (v_org_beta, 'Vendor A') returning id into v_vendor;

  -- First snoozed rec — gets unsnoozed in the happy path
  insert into recommendations
    (id, organization_id, inventory_item_id, suggested_vendor_id,
     suggested_unit_price, suggested_landed_cost, kind, why, status, snoozed_until)
    values ('00000000-0000-0000-0000-000000000099'::uuid,
            v_org_beta, v_item, v_vendor, 5.0, 6.0, 'exact_match', 'cheaper', 'snoozed', now() + interval '3 days');

  -- Second snoozed rec — used for the capability-denial assertion later
  insert into recommendations
    (id, organization_id, inventory_item_id, suggested_vendor_id,
     suggested_unit_price, suggested_landed_cost, kind, why, status, snoozed_until)
    values ('00000000-0000-0000-0000-0000000000aa'::uuid,
            v_org_beta, v_item, v_vendor, 5.0, 6.0, 'exact_match', 'cheaper', 'snoozed', now() + interval '3 days');
end $$;

-- Authenticate as acme owner and write a whitelisted setting
do $$
declare v_user uuid;
begin
  v_user := (select id from users where organization_id = (select id from organizations where name = 'acme') limit 1);
  perform test_set_auth_uid(v_user);
  perform set_org_setting('optimization.default_mode', '"cheapest"'::jsonb);
end $$;

select is(
  (select value from org_settings
    where organization_id = (select id from organizations where name = 'acme')
      and key = 'optimization.default_mode'),
  '"cheapest"'::jsonb,
  'set_org_setting writes the value for a whitelisted key'
);

select is(
  (select updated_by from org_settings
    where organization_id = (select id from organizations where name = 'acme')
      and key = 'optimization.default_mode'),
  auth.uid(),
  'set_org_setting records updated_by = auth.uid()'
);

-- Unknown key raises
select throws_ok(
  $$select set_org_setting('optimization.bogus_key', '"x"'::jsonb)$$,
  'P0001',
  'invalid: unknown setting key optimization.bogus_key',
  'set_org_setting raises on unknown key'
);

-- Capability denial: strip settings.write from staff, demote user to staff, re-auth
do $$
declare v_user uuid;
begin
  set local role postgres;
  delete from role_capabilities where role = 'staff' and capability = 'settings.write';
  v_user := (select id from users where organization_id = (select id from organizations where name = 'acme') limit 1);
  update users set role = 'staff' where id = v_user;
  perform test_set_auth_uid(v_user);
end $$;

select throws_ok(
  $$select set_org_setting('optimization.default_mode', '"smart"'::jsonb)$$,
  'P0001',
  'forbidden: capability',
  'set_org_setting raises forbidden:capability for role without settings.write'
);

-- Restore the capability so later tests aren't affected
do $$
begin
  set local role postgres;
  insert into role_capabilities (role, capability, granted) values ('staff', 'settings.write', true)
    on conflict do nothing;
end $$;

-- ---------------------------------------------------------------------------
-- unsnooze_recommendation
-- ---------------------------------------------------------------------------
select has_function('public', 'unsnooze_recommendation', array['uuid'],
  'unsnooze_recommendation(uuid) function exists');

-- Authenticate as beta owner and unsnooze rec 99
do $$
declare v_user uuid;
begin
  set local role postgres;
  v_user := (select id from users where organization_id = (select id from organizations where name = 'beta') limit 1);
  perform test_set_auth_uid(v_user);
  perform unsnooze_recommendation('00000000-0000-0000-0000-000000000099'::uuid);
end $$;

select is(
  (select status::text from recommendations where id = '00000000-0000-0000-0000-000000000099'::uuid),
  'active',
  'unsnooze_recommendation flips status to active'
);

select is(
  (select snoozed_until from recommendations where id = '00000000-0000-0000-0000-000000000099'::uuid),
  null::timestamptz,
  'unsnooze_recommendation clears snoozed_until'
);

-- Calling on an already-active rec raises
select throws_ok(
  $$select unsnooze_recommendation('00000000-0000-0000-0000-000000000099'::uuid)$$,
  'P0001',
  'forbidden: rec not snoozed or not in org',
  'unsnooze_recommendation raises on already-active rec'
);

-- Capability denial: strip recommendation.act from staff, demote beta user, re-auth
do $$
declare v_user uuid;
begin
  set local role postgres;
  delete from role_capabilities where role = 'staff' and capability = 'recommendation.act';
  v_user := (select id from users where organization_id = (select id from organizations where name = 'beta') limit 1);
  update users set role = 'staff' where id = v_user;
  perform test_set_auth_uid(v_user);
end $$;

select throws_ok(
  $$select unsnooze_recommendation('00000000-0000-0000-0000-0000000000aa'::uuid)$$,
  'P0001',
  'forbidden: capability',
  'unsnooze_recommendation raises forbidden:capability for role without recommendation.act'
);

-- Restore
do $$
begin
  set local role postgres;
  insert into role_capabilities (role, capability, granted) values ('staff', 'recommendation.act', true)
    on conflict do nothing;
end $$;

select * from finish();
rollback;
