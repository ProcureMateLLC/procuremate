\i supabase/tests/setup.sql
begin;
select plan(4);

select has_column('public', 'inventory_items', 'removed_at', 'removed_at exists');
select has_column('public', 'inventory_items', 'removed_by', 'removed_by exists');
select has_column('public', 'inventory_items', 'removed_reason', 'removed_reason exists');

-- Partial index should not include removed rows (proxied via index existence)
select has_index('public', 'inventory_items', 'inventory_items_live_idx', 'live partial index exists');

select * from finish();
rollback;
