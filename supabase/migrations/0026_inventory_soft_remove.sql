-- =============================================================================
-- 0026_inventory_soft_remove — soft-removal columns.
-- The cascade trigger that cancels active recommendations lives in 0028
-- (depends on the recommendations table existing).
-- =============================================================================

alter table inventory_items
  add column removed_at     timestamptz null,
  add column removed_by     uuid null references users(id) on delete set null,
  add column removed_reason text null;

create index inventory_items_live_idx
  on inventory_items(organization_id, last_updated_at desc)
  where removed_at is null;
