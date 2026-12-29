\i supabase/tests/setup.sql
begin;
select plan(6);

-- The urgency sweep rewrites urgency_level/days_until_stockout on every active
-- recommendation every 30 minutes. With an unconditional AFTER UPDATE audit
-- trigger that produced 76,689 of audit_log's 84,395 rows — 91% of the table,
-- and 60% of the whole database — describing nothing a person did.
--
-- The trigger is now gated on `status`. Both directions are asserted, because a
-- gate that suppressed everything would also make the noise assertions pass
-- while silently destroying the accept/dismiss/receive trail. The row trigger is
-- the ONLY audit source for recommendations, so that trail has no other home.

do $$
declare v_org uuid; v_user uuid; v_item uuid; v_vendor uuid; v_rec uuid;
begin
  set local role postgres;
  select org_id, user_id into v_org, v_user from test_make_org('audscope');
  insert into vendors (organization_id, name) values (v_org, 'V') returning id into v_vendor;
  insert into inventory_items (organization_id, display_name, quantity_on_hand)
    values (v_org, 'Gloves', 5) returning id into v_item;
  insert into recommendations
    (organization_id, inventory_item_id, suggested_vendor_id,
     suggested_unit_price, suggested_landed_cost, kind, why)
    values (v_org, v_item, v_vendor, 10.00, 12.00, 'exact_match', 'audit scope probe')
    returning id into v_rec;

  perform set_config('test.rec_id', v_rec::text, true);
end $$;

-- ── INSERT is still audited: a recommendation appearing is the event ────────
select is(
  (select count(*)::int from audit_log
    where target_type = 'recommendations'
      and target_id = current_setting('test.rec_id')
      and action = 'insert'),
  1,
  'creating a recommendation still writes one audit row'
);

-- ── The noise: an urgency-only rewrite must audit nothing ──────────────────
-- This is exactly what engine_update_rec_urgency() writes.
update recommendations
   set urgency_level = 'high', days_until_stockout = 3, updated_at = now()
 where id = current_setting('test.rec_id')::uuid;

select is(
  (select count(*)::int from audit_log
    where target_type = 'recommendations'
      and target_id = current_setting('test.rec_id')
      and action = 'update'),
  0,
  'an urgency-only rewrite writes NO audit row'
);

-- Run it twice: the sweep is periodic, so a gate that only suppressed the
-- first write would still leak a row per sweep.
update recommendations
   set urgency_level = 'critical', days_until_stockout = 1, updated_at = now()
 where id = current_setting('test.rec_id')::uuid;

select is(
  (select count(*)::int from audit_log
    where target_type = 'recommendations'
      and target_id = current_setting('test.rec_id')
      and action = 'update'),
  0,
  'a second urgency-only rewrite still writes NO audit row'
);

-- ── The signal: a status transition must still be audited ─────────────────
update recommendations
   set status = 'dismissed', dismissed_at = now(), updated_at = now()
 where id = current_setting('test.rec_id')::uuid;

select is(
  (select count(*)::int from audit_log
    where target_type = 'recommendations'
      and target_id = current_setting('test.rec_id')
      and action = 'update'),
  1,
  'a status transition IS audited — the human-decision trail survives'
);

-- ── Structure: the unconditional trigger is gone, the split pair is live ───
select is(
  (select count(*)::int from pg_trigger t
     join pg_class c on c.oid = t.tgrelid
    where c.relname = 'recommendations'
      and not t.tgisinternal
      and t.tgname = 'trg_audit_row'),
  0,
  'the unconditional trg_audit_row is gone from recommendations'
);

select is(
  (select count(*)::int from pg_trigger t
     join pg_class c on c.oid = t.tgrelid
    where c.relname = 'recommendations'
      and not t.tgisinternal
      and t.tgname in ('trg_audit_row_insert', 'trg_audit_row_update')),
  2,
  'the split insert/update audit triggers are in place'
);

select * from finish();
rollback;
