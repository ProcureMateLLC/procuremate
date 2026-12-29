-- =============================================================================
-- 0038_index_foreign_keys — add covering indexes for foreign keys flagged by
-- the performance advisor (unindexed_foreign_keys). Without a covering index,
-- joins and ON DELETE / ON UPDATE checks against the parent row scan the child
-- table. Tables are small today, but these indexes keep cascades cheap as data
-- grows. The service-role triage table migration_0025_skipped is intentionally
-- left unindexed (dead-letter table, never queried by FK).
-- =============================================================================

create index if not exists inventory_conflicts_inventory_item_idx on public.inventory_conflicts (inventory_item_id);
create index if not exists inventory_conflicts_resolved_by_idx     on public.inventory_conflicts (resolved_by);

create index if not exists inventory_items_conflict_open_idx       on public.inventory_items (conflict_open_id);
create index if not exists inventory_items_removed_by_idx          on public.inventory_items (removed_by);

create index if not exists item_identifiers_org_idx                on public.item_identifiers (organization_id);
create index if not exists item_identifiers_vendor_idx             on public.item_identifiers (vendor_id);

create index if not exists org_settings_updated_by_idx             on public.org_settings (updated_by);

create index if not exists recommendations_canonical_item_idx      on public.recommendations (canonical_item_id);
create index if not exists recommendations_current_vendor_idx      on public.recommendations (current_vendor_id);
create index if not exists recommendations_price_source_idx        on public.recommendations (price_source_id);
create index if not exists recommendations_recreated_from_idx      on public.recommendations (recreated_from_id);
create index if not exists recommendations_suggested_vendor_idx    on public.recommendations (suggested_vendor_id);

create index if not exists reorder_proposals_decided_by_idx        on public.reorder_threshold_proposals (decided_by);
create index if not exists reorder_proposals_item_idx              on public.reorder_threshold_proposals (inventory_item_id);
