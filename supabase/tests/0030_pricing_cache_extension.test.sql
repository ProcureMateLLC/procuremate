\i supabase/tests/setup.sql
begin;
select plan(6);

select has_column('public', 'vendor_prices', 'canonical_item_id', 'canonical_item_id added');
select col_is_null('public', 'vendor_prices', 'inventory_item_id', 'inventory_item_id is now nullable');
select has_column('public', 'vendors', 'tier', 'vendors.tier added');
select has_column('public', 'vendors', 'in_universe', 'vendors.in_universe added');
select has_column('public', 'vendors', 'verify_seller', 'vendors.verify_seller added');
select has_function('public', 'price_is_stale', ARRAY['timestamptz','uuid'], 'price_is_stale present');

select * from finish();
rollback;
