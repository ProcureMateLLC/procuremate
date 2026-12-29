\i supabase/tests/setup.sql
begin;
select no_plan();

-- Schema hygiene from the 2026-10-28 audit (20261101141000, 20261101141100).

-- Dropped functions stay dropped. The name-only form fails if any overload of
-- the name exists, so a migration that brings one back on purpose updates this.
select hasnt_function('public', name, 'dropped: ' || name)
from (values
  ('soft_delete_organization'), ('active_user_count'), ('create_org_from_onboarding'),
  ('rec_lifecycle_approve'), ('rec_lifecycle_cancel'), ('ensure_room_qr_token'),
  ('regenerate_room_qr_token'), ('set_room_qr_enabled'), ('room_qr_new_token'),
  ('retailer_connection_upsert'), ('reorder_buildings'), ('reorder_rooms'),
  ('restock_projection_for_org'), ('set_org_par_config'), ('advance_onboarding_status'),
  ('cancel_request'), ('engine_expire_stale'), ('engine_recreate_dismissed'),
  ('engine_resurface_snoozed'), ('delete_camera_safely')
) as dropped(name);

-- The live replacements and the functions kept on purpose are still there.
select has_function('public', 'retailer_connection_upsert_for_org', 'retailer_connection_upsert_for_org kept');
select has_function('public', 'remove_camera_safely', 'remove_camera_safely kept');
select has_function('public', 'purge_deleted_organizations', 'purge_deleted_organizations kept');
select has_function('public', 'create_org_with_locations', 'create_org_with_locations kept');

-- Unused indexes are gone; the unique key that vendors_org_idx duplicated stays.
select hasnt_index('public', tbl, idx, 'dropped index: ' || idx)
from (values
  ('vendors', 'vendors_org_idx'), ('inventory_items', 'inventory_items_display_name_trgm'),
  ('rooms', 'rooms_name_trgm'), ('canonical_items', 'canonical_items_name_idx'),
  ('canonical_items', 'canonical_items_category_idx'), ('vendors', 'vendors_tier_idx'),
  ('invoices', 'invoices_extend_run_idx'), ('stock_requests', 'stock_requests_batch_idx')
) as dropped(tbl, idx);
select has_index('public', 'vendors', 'vendors_organization_id_name_key',
  'the vendors unique key still serves (organization_id, name) lookups');

-- Realtime no longer streams tables nobody subscribes to.
select is(
  (select count(*)::int from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public'
      and tablename in ('cameras', 'inventory_items', 'camera_events')),
  0,
  'supabase_realtime carries none of the unused camera and inventory tables');

-- Every auth.uid() in the cameras and vendors policies sits in a scalar
-- subquery, so it is evaluated once per statement (advisor auth_rls_initplan).
select is(
  (select coalesce(sum(
      regexp_count(coalesce(qual, '') || ' ' || coalesce(with_check, ''), 'auth\.uid\(\)')
      - regexp_count(coalesce(qual, '') || ' ' || coalesce(with_check, ''), 'SELECT auth\.uid\(\)')
    ), 0)::int
     from pg_policies where schemaname = 'public' and tablename in ('cameras', 'vendors')),
  0,
  'cameras and vendors policies wrap auth.uid() in a subquery');

-- canonical_redirects keeps one read policy and no write policy, so row
-- security still refuses direct writes; merge_inventory_skus is the writer.
select is(
  (select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'canonical_redirects'),
  1,
  'canonical_redirects has a single policy');
select is(
  (select cmd from pg_policies where schemaname = 'public' and tablename = 'canonical_redirects'),
  'SELECT',
  'that policy only grants reads');

do $$
declare
  v_org uuid;
  v_user uuid;
begin
  select org_id, user_id into v_org, v_user from test_make_org('HygieneOrg');
  perform set_config('test.hygiene_org', v_org::text, true);
  perform set_config('test.hygiene_user', v_user::text, true);
end $$;
select test_set_auth_uid(current_setting('test.hygiene_user')::uuid);
select throws_ok(
  $$ insert into canonical_redirects (organization_id, from_canonical_item_id, to_canonical_item_id)
     values (current_setting('test.hygiene_org')::uuid, gen_random_uuid(), gen_random_uuid()) $$,
  '42501', null,
  'a member still cannot write canonical_redirects directly');
reset role;

select * from finish();
rollback;
