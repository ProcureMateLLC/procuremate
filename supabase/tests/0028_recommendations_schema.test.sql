\i supabase/tests/setup.sql
begin;
select plan(9);

select has_table('public', 'recommendations', 'recommendations exists');
select has_table('public', 'reorder_threshold_proposals', 'reorder_threshold_proposals exists');
select has_column('public', 'recommendations', 'recreated_from_id', 'recreated_from_id present');
select hasnt_column('public', 'recommendations', 'pricing_stale', 'pricing_stale NOT present (computed on read)');

-- soft-remove cascade trigger cancels active recs
do $$
declare
  v_org uuid; v_user uuid; v_item uuid; v_vendor uuid; v_rec uuid;
begin
  select org_id, user_id into v_org, v_user from test_make_org('RecTest');
  insert into vendors (organization_id, name) values (v_org, 'V') returning id into v_vendor;
  insert into inventory_items (organization_id, display_name, quantity_on_hand)
    values (v_org, 'Item', 5) returning id into v_item;
  insert into recommendations
    (organization_id, inventory_item_id, suggested_vendor_id,
     suggested_unit_price, suggested_landed_cost, kind, why)
    values (v_org, v_item, v_vendor, 10.00, 12.00, 'exact_match', 'cheaper')
    returning id into v_rec;
end $$;

select is(
  (select status from recommendations where why = 'cheaper'),
  'active'::recommendation_status_t,
  'recommendation starts active'
);

-- soft-remove the item
update inventory_items set removed_at = now() where display_name = 'Item';

select is(
  (select status from recommendations where why = 'cheaper'),
  'cancelled_item_removed'::recommendation_status_t,
  'cascade trigger flipped rec to cancelled_item_removed'
);
select isnt(
  (select cancelled_at from recommendations where why = 'cheaper'),
  null,
  'cancelled_at populated'
);
select is(
  (select cancelled_reason from recommendations where why = 'cheaper'),
  'item_soft_removed',
  'cancelled_reason populated'
);

-- recreated_from_id can hold a self-reference (foreign key to recommendations)
do $$
declare
  v_orig uuid; v_new uuid;
begin
  v_orig := (select id from recommendations where why = 'cheaper');
  insert into recommendations
    (organization_id, inventory_item_id, suggested_vendor_id,
     suggested_unit_price, suggested_landed_cost, kind, why, recreated_from_id, status)
    select organization_id, inventory_item_id, suggested_vendor_id,
           suggested_unit_price, suggested_landed_cost, kind, 'resurfaced', v_orig, 'active'
      from recommendations where id = v_orig
    returning id into v_new;
end $$;
select pass('recreated_from_id self-reference accepted');

select * from finish();
rollback;
