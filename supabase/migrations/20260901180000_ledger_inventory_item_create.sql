-- 2026-09-01  Admit 'inventory_item_create' to the mobile write ledger.
--
-- The room-scoped item-create seam (POST /api/mobile/inventory ->
-- createItemsInRoom) claims the ledger before its first write, because
-- create_inventory_item merges into the existing (product, room) row and
-- applies the quantity as a delta — a replayed batch would count the shelf
-- twice. The ledger's command CHECK is an allowlist, not documentation
-- (mobile_write_claim is reachable with a tenant token), so the new command
-- must be named here before the seam can claim under it; without this every
-- claim violates mobile_write_commits_command_known and the endpoint 500s.
alter table public.mobile_write_commits
  drop constraint mobile_write_commits_command_known;
alter table public.mobile_write_commits
  add constraint mobile_write_commits_command_known check (
    command in (
      'internal_transfer',
      'receiving_check_in',
      'invoice_approval',
      'inventory_item_create'
    )
  );
