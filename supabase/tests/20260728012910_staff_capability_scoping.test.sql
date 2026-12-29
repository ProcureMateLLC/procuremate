\i supabase/tests/setup.sql
begin;
select plan(7);

-- 0029 seeded every capability for every role and said a data-only UPDATE would
-- follow. 20260728012910 is that UPDATE. These assertions pin BOTH halves: the
-- three revoked capabilities are denied to staff, and the day-to-day ones staff
-- still need are untouched. Without the positive controls a migration that
-- revoked everything would pass this file.
--
-- role_has_capability is self-scoped (20260708130000): a caller may only probe
-- their own uid. So each half authenticates as the user it is asking about.
do $$
declare v_org uuid; v_owner uuid; v_staff uuid;
begin
  set local role postgres;
  select org_id, user_id into v_org, v_owner from test_make_org('cap_scope');
  v_staff := gen_random_uuid();
  insert into auth.users
    (id, email, created_at, updated_at, raw_app_meta_data, raw_user_meta_data,
     is_super_admin, encrypted_password)
    values (v_staff, 'cap_scope_staff@example.test', now(), now(), '{}'::jsonb,
            '{}'::jsonb, false, '');
  insert into users (id, organization_id, email, name, role)
    values (v_staff, v_org, 'cap_scope_staff@example.test', 'Staffer', 'staff');
  perform set_config('test.staff_uid', v_staff::text, true);
  perform set_config('test.owner_uid', v_owner::text, true);
  perform test_set_auth_uid(v_staff);
end $$;

-- ── Revoked: purchasing and administrative authority ───────────────────────
select is(
  role_has_capability(current_setting('test.staff_uid')::uuid, 'recommendation.act'),
  false,
  'staff cannot act on vendor-switch recommendations'
);

select is(
  role_has_capability(current_setting('test.staff_uid')::uuid, 'vendor.manage'),
  false,
  'staff cannot manage the vendor universe'
);

select is(
  role_has_capability(current_setting('test.staff_uid')::uuid, 'settings.write'),
  false,
  'staff cannot write org settings'
);

-- ── Retained: the day-to-day floor work staff are hired to do ──────────────
-- These are the guards against over-revoking; they must stay true.
select is(
  role_has_capability(current_setting('test.staff_uid')::uuid, 'inventory.adjust'),
  true,
  'staff can still adjust inventory quantities'
);

select is(
  role_has_capability(current_setting('test.staff_uid')::uuid, 'inventory.create'),
  true,
  'staff can still create inventory items'
);

select is(
  role_has_capability(current_setting('test.staff_uid')::uuid, 'invoice.confirm'),
  true,
  'staff can still confirm an invoice'
);

-- ── Admins are unaffected ──────────────────────────────────────────────────
do $$
begin
  set local role postgres;
  perform test_set_auth_uid(current_setting('test.owner_uid')::uuid);
end $$;

select is(
  role_has_capability(current_setting('test.owner_uid')::uuid, 'recommendation.act'),
  true,
  'owner retains recommendation.act'
);

select * from finish();
rollback;
