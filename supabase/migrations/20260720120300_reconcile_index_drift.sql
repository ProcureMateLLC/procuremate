-- 20260720120300_reconcile_index_drift.sql
-- Reconcile two out-of-band index drifts found during the DB-readiness audit, so
-- prod's index set matches what these migrations produce (the repo is the source
-- of truth). Both are idempotent.
--
-- 1) transfers_to_room_item_created_idx exists on PROD but is created by no
--    migration (added out-of-band) and the performance advisor reports it has
--    never been used. The committed transfers indexes (0078 transfers_to_room_idx
--    et al.) cover the real access paths. Drop the orphan so a fresh reset and
--    prod agree.
drop index if exists public.transfers_to_room_item_created_idx;

-- 2) vendor_prices_stale_check_idx is created by 0053 (it supports the pricing
--    runner's staleness check) and is present on a fresh reset, but it is MISSING
--    on prod (dropped out-of-band at some point). Restore it to match the repo.
--    Definition copied verbatim from 0053.
create index if not exists vendor_prices_stale_check_idx
  on public.vendor_prices(organization_id, vendor_id, inventory_item_id, quoted_at desc)
  where is_current = true;
