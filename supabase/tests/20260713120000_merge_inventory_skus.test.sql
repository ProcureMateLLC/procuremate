\i supabase/tests/setup.sql
begin;
select plan(26);

-- ---------------------------------------------------------------------------
-- PM-253: merge_inventory_skus merges an already-split duplicate canonical SKU
-- into a survivor — per-room combine (PM-173 recipe) or canonical repoint —
-- writes an org-scoped redirect, and create_inventory_item follows redirects.
-- ---------------------------------------------------------------------------

-- Org + building + two rooms, created via RPCs as the owner.
do $$
declare v_org uuid; v_user uuid; v_b uuid; v_r1 uuid; v_r2 uuid;
begin
  select org_id, user_id into v_org, v_user from test_make_org('MergeSkus');
  perform set_config('test.org', v_org::text, true);
  perform set_config('test.user', v_user::text, true);
  perform test_set_auth_uid(v_user);
  v_b  := create_building('Main building');
  v_r1 := create_room('Pantry', v_b);
  v_r2 := create_room('Annex', v_b);
  perform set_config('test.r1', v_r1::text, true);
  perform set_config('test.r2', v_r2::text, true);
end $$;

-- Seed as postgres (bypasses write gates):
--  * survivor canonical "Sunny D" with a Pantry row (qty 30),
--  * loser canonical "SunnyD" with a Pantry row (qty 12 — combine path) and an
--    Annex row (qty 5 — repoint path),
--  * children hanging off the combined loser row (a change + a current price),
--  * a redirect chain other→loser (must compress) and a stale survivor→loser
--    redirect (must be deleted, not become a self-loop).
set local role postgres;
do $$
declare
  v_org uuid := current_setting('test.org')::uuid;
  v_surv_can uuid; v_loser_can uuid; v_other_can uuid;
  v_surv_item uuid; v_loser_item1 uuid; v_loser_item2 uuid;
  v_vendor uuid; v_loser_price uuid; v_loser_rec uuid;
begin
  insert into canonical_items (canonical_name, alt_names, vertical, category, unit_of_measure)
    values ('Sunny D', array['sunny d'], 'other', 'other', 'each') returning id into v_surv_can;
  insert into canonical_items (canonical_name, alt_names, vertical, category, unit_of_measure)
    values ('SunnyD', array['sunnyd'], 'other', 'other', 'each') returning id into v_loser_can;
  insert into canonical_items (canonical_name, alt_names, vertical, category, unit_of_measure)
    values ('Chain Source', array['chain source'], 'other', 'other', 'each') returning id into v_other_can;
  perform set_config('test.surv_can', v_surv_can::text, true);
  perform set_config('test.loser_can', v_loser_can::text, true);
  perform set_config('test.other_can', v_other_can::text, true);
  -- Snapshot before the merge — the shared canonical_items catalog must be
  -- byte-for-byte untouched by an org-scoped merge (assertions 21-22).
  perform set_config('test.canon_count_before', (select count(*) from canonical_items)::text, true);

  insert into inventory_items
    (organization_id, canonical_item_id, display_name, room_id, quantity_on_hand, source_breakdown)
    values (v_org, v_surv_can, 'Sunny D', current_setting('test.r1')::uuid, 30, '{"manual":30}'::jsonb)
    returning id into v_surv_item;
  insert into inventory_items
    (organization_id, canonical_item_id, display_name, room_id, quantity_on_hand, source_breakdown)
    values (v_org, v_loser_can, 'SunnyD', current_setting('test.r1')::uuid, 12, '{"manual":10,"purchased":2}'::jsonb)
    returning id into v_loser_item1;
  insert into inventory_items
    (organization_id, canonical_item_id, display_name, room_id, quantity_on_hand, source_breakdown)
    values (v_org, v_loser_can, 'SunnyD', current_setting('test.r2')::uuid, 5, '{"manual":5}'::jsonb)
    returning id into v_loser_item2;
  perform set_config('test.surv_item', v_surv_item::text, true);
  perform set_config('test.loser_item1', v_loser_item1::text, true);
  perform set_config('test.loser_item2', v_loser_item2::text, true);

  insert into vendors (organization_id, name) values (v_org, 'Acme') returning id into v_vendor;
  perform set_config('test.vendor', v_vendor::text, true);
  insert into inventory_changes (organization_id, inventory_item_id, quantity_delta, source)
    values (v_org, v_loser_item1, 12, 'manual');

  -- Dedup fixture (vendor_prices): the survivor Pantry row already has its
  -- own current Acme price (older quoted_at); the loser row's Acme price is
  -- newer. After the merge repoints the loser price onto the survivor row,
  -- the survivor holds two current Acme prices — the RPC's dedup block must
  -- keep exactly one, the greatest quoted_at (assertions 18-19).
  insert into vendor_prices
    (organization_id, inventory_item_id, canonical_item_id, vendor_id, unit_price, is_current, quoted_at)
    values (v_org, v_loser_item1, v_loser_can, v_vendor, 3.5, true, now())
    returning id into v_loser_price;
  perform set_config('test.loser_price', v_loser_price::text, true);
  insert into vendor_prices
    (organization_id, inventory_item_id, canonical_item_id, vendor_id, unit_price, is_current, quoted_at)
    values (v_org, v_surv_item, v_surv_can, v_vendor, 4.25, true, now() - interval '1 day');

  -- Dedup fixture (recommendations): same idea, one active rec on each side
  -- for the same suggested vendor — after the loser rec repoints onto the
  -- survivor row, exactly one active rec per (item, vendor) must survive
  -- (assertions 20-21). The loser's rec gets an explicit later updated_at
  -- than the survivor's own rec so the "keep most recent" branch is actually
  -- exercised — both rows are otherwise inserted in the same transaction and
  -- would default to an identical now(), which would only ever exercise the
  -- id tie-break.
  insert into recommendations
    (organization_id, inventory_item_id, suggested_vendor_id, suggested_unit_price, suggested_landed_cost, kind, why, updated_at)
    values (v_org, v_surv_item, v_vendor, 4.25, 4.75, 'exact_match', 'baseline', now() - interval '1 day');
  insert into recommendations
    (organization_id, inventory_item_id, suggested_vendor_id, suggested_unit_price, suggested_landed_cost, kind, why, updated_at)
    values (v_org, v_loser_item1, v_vendor, 3.5, 4.0, 'exact_match', 'cheaper', now())
    returning id into v_loser_rec;
  perform set_config('test.loser_rec', v_loser_rec::text, true);

  insert into canonical_redirects (organization_id, from_canonical_item_id, to_canonical_item_id)
    values (v_org, v_other_can, v_loser_can);
  insert into canonical_redirects (organization_id, from_canonical_item_id, to_canonical_item_id)
    values (v_org, v_surv_can, v_loser_can);
end $$;

-- Second org: an independent row on the SAME loser canonical (the shared
-- canonical_items catalog spans orgs; inventory rows and redirects do not).
-- Used below to assert org A's merge can't leak across tenants, and that
-- org B merging the same pair fails on its own (empty) data.
do $$
declare v_org_b uuid; v_user_b uuid; v_item_b uuid;
begin
  select org_id, user_id into v_org_b, v_user_b from test_make_org('MergeSkusOther');
  perform set_config('test.org_b', v_org_b::text, true);
  perform set_config('test.user_b', v_user_b::text, true);
  insert into inventory_items
    (organization_id, canonical_item_id, display_name, quantity_on_hand, source_breakdown)
    values (v_org_b, current_setting('test.loser_can')::uuid, 'SunnyD', 7, '{"manual":7}'::jsonb)
    returning id into v_item_b;
  perform set_config('test.orgb_item', v_item_b::text, true);
end $$;

-- Back to the owner for the gated RPC calls.
do $$ begin perform test_set_auth_uid(current_setting('test.user')::uuid); end $$;

-- 1. The merge succeeds.
select lives_ok(
  format('select merge_inventory_skus(%L::uuid, %L::uuid)',
         current_setting('test.loser_can'), current_setting('test.surv_can')),
  'owner can merge the loser SKU into the survivor');

-- 2-4. Combine path (Pantry): quantity summed, loser row deleted, breakdown merged key-wise.
select is(
  (select quantity_on_hand from inventory_items where id = current_setting('test.surv_item')::uuid),
  42, 'survivor Pantry quantity = 30 + 12');
select is(
  (select count(*)::int from inventory_items where id = current_setting('test.loser_item1')::uuid),
  0, 'combined loser row is deleted');
select is(
  (select source_breakdown from inventory_items where id = current_setting('test.surv_item')::uuid),
  '{"manual":40,"purchased":2}'::jsonb, 'source_breakdown merged key-wise');

-- 5-6. Repoint path (Annex): canonical + display_name adopt the survivor.
select is(
  (select canonical_item_id from inventory_items where id = current_setting('test.loser_item2')::uuid),
  current_setting('test.surv_can')::uuid, 'Annex row repointed to survivor canonical');
select is(
  (select display_name from inventory_items where id = current_setting('test.loser_item2')::uuid),
  'Sunny D', 'Annex row adopts the survivor display name');

-- 7-8. Children moved to the survivor row / canonical.
select is(
  (select count(*)::int from inventory_changes
    where inventory_item_id = current_setting('test.surv_item')::uuid and quantity_delta = 12),
  1, 'loser change history repointed to the survivor row');
-- Count is 2, not 1: the survivor row already carried its own pre-existing
-- Acme price (dedup fixture) before the loser's price repointed onto it.
-- Row-count doesn't dedup — is_current does (see assertions 18-19).
select is(
  (select count(*)::int from vendor_prices
    where inventory_item_id = current_setting('test.surv_item')::uuid
      and canonical_item_id = current_setting('test.surv_can')::uuid),
  2, 'vendor price repointed (row FK and canonical FK) alongside the survivor''s own price');

-- 9. Zero-delta merge marker in History (delta sums stay consistent).
select is(
  (select count(*)::int from inventory_changes
    where inventory_item_id = current_setting('test.surv_item')::uuid
      and quantity_delta = 0 and notes like 'Merged%'),
  1, 'a zero-delta merge marker row is written on the survivor');

-- 10-12. Redirect bookkeeping: loser→survivor written, chain compressed, stale row gone.
select is(
  (select to_canonical_item_id from canonical_redirects
    where organization_id = current_setting('test.org')::uuid
      and from_canonical_item_id = current_setting('test.loser_can')::uuid),
  current_setting('test.surv_can')::uuid, 'redirect loser→survivor written');
select is(
  (select to_canonical_item_id from canonical_redirects
    where organization_id = current_setting('test.org')::uuid
      and from_canonical_item_id = current_setting('test.other_can')::uuid),
  current_setting('test.surv_can')::uuid, 'pre-existing chain other→loser compressed to other→survivor');
select is(
  (select count(*)::int from canonical_redirects
    where organization_id = current_setting('test.org')::uuid
      and from_canonical_item_id = current_setting('test.surv_can')::uuid),
  0, 'stale survivor→loser redirect deleted (no self-loop)');

-- 13-14. Guards: re-run has nothing to merge; self-merge rejected.
select throws_ok(
  format('select merge_inventory_skus(%L::uuid, %L::uuid)',
         current_setting('test.loser_can'), current_setting('test.surv_can')),
  'P0001', 'invalid: nothing to merge', 're-running the merge raises cleanly');
select throws_ok(
  format('select merge_inventory_skus(%L::uuid, %L::uuid)',
         current_setting('test.surv_can'), current_setting('test.surv_can')),
  'P0001', 'invalid: two distinct canonical ids required', 'self-merge rejected');

-- 15-16. create_inventory_item follows the redirect: adding the LOSER canonical
-- lands on the survivor row (merge-on-add after redirect).
select is(
  create_inventory_item(current_setting('test.loser_can')::uuid, 'SunnyD', 3,
                        'manual'::inventory_change_source_t, null, current_setting('test.r1')::uuid),
  current_setting('test.surv_item')::uuid, 'create_inventory_item redirects to the survivor row');
select is(
  (select quantity_on_hand from inventory_items where id = current_setting('test.surv_item')::uuid),
  45, 'the redirected add applied its quantity to the survivor');

-- 17. Staff cannot merge (capability gate).
do $$
declare v_staff uuid := gen_random_uuid();
begin
  set local role postgres;
  insert into auth.users
    (id, email, created_at, updated_at, raw_app_meta_data, raw_user_meta_data, is_super_admin, encrypted_password)
    values (v_staff, 'merge_staff@example.test', now(), now(), '{}'::jsonb, '{}'::jsonb, false, '');
  insert into users (id, organization_id, email, name, role)
    values (v_staff, current_setting('test.org')::uuid, 'merge_staff@example.test', 'S', 'staff');
  perform test_set_auth_uid(v_staff);
end $$;
select throws_ok(
  format('select merge_inventory_skus(%L::uuid, %L::uuid)',
         current_setting('test.other_can'), current_setting('test.surv_can')),
  'P0001', 'forbidden: capability', 'staff cannot merge');

-- 18-19. Dedup (vendor_prices): at most one is_current price per (item,
-- vendor). The survivor's own older Acme price and the loser's newer Acme
-- price both land on the survivor row; the RPC's dedup block must keep only
-- the greatest quoted_at (the repointed loser price) and demote the rest.
select is(
  (select count(*)::int from vendor_prices
    where inventory_item_id = current_setting('test.surv_item')::uuid
      and vendor_id = current_setting('test.vendor')::uuid
      and is_current = true),
  1, 'at most one is_current vendor price survives per (item, vendor)');
select is(
  (select id from vendor_prices
    where inventory_item_id = current_setting('test.surv_item')::uuid
      and vendor_id = current_setting('test.vendor')::uuid
      and is_current = true),
  current_setting('test.loser_price')::uuid,
  'the kept current price is the one with the greatest quoted_at');

-- 20-21. Dedup (recommendations): same mechanic, keyed on (item,
-- suggested_vendor) and tie-broken on updated_at/created_at instead of
-- quoted_at. The survivor is the loser's rec (later updated_at) — pin its id
-- to prove the recency branch fired, not just the id tie-break.
select is(
  (select count(*)::int from recommendations
    where inventory_item_id = current_setting('test.surv_item')::uuid
      and suggested_vendor_id = current_setting('test.vendor')::uuid
      and status = 'active'),
  1, 'at most one active recommendation survives per (item, vendor)');
select is(
  (select id from recommendations
    where inventory_item_id = current_setting('test.surv_item')::uuid
      and suggested_vendor_id = current_setting('test.vendor')::uuid
      and status = 'active'),
  current_setting('test.loser_rec')::uuid,
  'the surviving recommendation is the one with the greatest updated_at');

-- 22-23. Shared catalog untouched: a merge is an org-scoped operation
-- (redirects + per-org children) — the canonical_items catalog itself, and
-- the loser's own row within it, are never written or removed.
select is(
  (select count(*)::int from canonical_items),
  current_setting('test.canon_count_before')::int,
  'canonical_items row count unchanged by the merge');
select is(
  (select canonical_name from canonical_items where id = current_setting('test.loser_can')::uuid),
  'SunnyD', 'the loser canonical''s own catalog row still exists with its original name');

-- 24-26. Cross-org isolation: org B holds an independent row on the SAME
-- loser canonical. Org A's merge above must never touch it, and org B
-- merging the identical (loser, survivor) pair must fail on its own empty
-- data, not be affected by org A's now-completed merge. Re-authenticate as
-- org B's owner (test 17 left the session as org A's staff user).
do $$ begin perform test_set_auth_uid(current_setting('test.user_b')::uuid); end $$;
select is(
  (select canonical_item_id from inventory_items where id = current_setting('test.orgb_item')::uuid),
  current_setting('test.loser_can')::uuid,
  'org B''s row still has the loser canonical — untouched by org A''s merge');
select is(
  (select count(*)::int from canonical_redirects
    where organization_id = current_setting('test.org_b')::uuid),
  0, 'org B has zero canonical_redirects rows');
select throws_ok(
  format('select merge_inventory_skus(%L::uuid, %L::uuid)',
         current_setting('test.loser_can'), current_setting('test.surv_can')),
  'P0001', 'invalid: survivor not found',
  'org B merging the same pair fails on its own empty survivor, independent of org A');

select * from finish();
rollback;
