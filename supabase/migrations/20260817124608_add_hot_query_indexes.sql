-- Query-backed indexes from the 2026-08-17 performance audit.
-- These match the app's tenant-first predicates, then its sort/range columns.

create index if not exists inventory_items_org_name_active_idx
  on public.inventory_items (organization_id, display_name)
  where removed_at is null;

create index if not exists inventory_changes_org_negative_created_idx
  on public.inventory_changes (organization_id, created_at desc, inventory_item_id)
  where quantity_delta < 0;

create index if not exists camera_events_org_status_triggered_idx
  on public.camera_events (organization_id, status, triggered_at desc);

create index if not exists invoices_org_created_idx
  on public.invoices (organization_id, created_at desc);

create index if not exists vendor_prices_current_org_item_idx
  on public.vendor_prices (organization_id, inventory_item_id)
  include (vendor_id, unit_price, shipping, pack_size, source)
  where is_current = true;
