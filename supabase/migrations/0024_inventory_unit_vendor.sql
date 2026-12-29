-- =============================================================================
-- Add `unit` and `primary_vendor` to inventory_items so the Add-Item sheet
-- (apps/web/components/inventory/add-item-sheet.tsx) can persist the unit
-- selector and Mate-suggested vendor instead of throwing them away.
--
-- Both nullable; existing rows stay valid. The inventory list reads `unit`
-- with a fallback to "units" so unmigrated rows still render sensibly.
-- =============================================================================

alter table public.inventory_items
  add column if not exists unit text,
  add column if not exists primary_vendor text;

comment on column public.inventory_items.unit is
  'Display unit chosen at item creation (ea, case, box, pack, lb, bottle, gal, etc). Free-form so verticals can use their own.';
comment on column public.inventory_items.primary_vendor is
  'Default supplier for restock prompts. Surfaced by the Add-Item sheet via Mate suggestion.';
