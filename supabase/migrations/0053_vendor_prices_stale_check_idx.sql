-- supabase/migrations/0053_vendor_prices_stale_check_idx.sql
-- Supports the pricing runner's staleness check: filter by (org, vendor, item)
-- on is_current rows ordered by quoted_at desc.
create index if not exists vendor_prices_stale_check_idx
  on public.vendor_prices(organization_id, vendor_id, inventory_item_id, quoted_at desc)
  where is_current = true;
