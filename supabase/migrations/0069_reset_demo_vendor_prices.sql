-- 0067: demote old sub-unit vendor prices for demo inventory items
-- The early buy-agent runs stored per-grain / per-sub-unit prices ($0.02–$0.05)
-- that don't reflect realistic wholesale prices. Demote everything except the
-- most-recently inserted is_current row per item so the new manually-entered
-- realistic prices become the baseline for savings comparisons.
--
-- Only touches rows whose unit_price < $1 (clearly sub-unit placeholder data).

update public.vendor_prices vp
set    is_current = false
where  vp.unit_price < 1.00
  and  vp.is_current = true
  and  exists (
         -- a newer is_current row exists for the same item in the same org
         select 1
         from   public.vendor_prices newer
         where  newer.inventory_item_id = vp.inventory_item_id
           and  newer.organization_id   = vp.organization_id
           and  newer.unit_price        >= 1.00
           and  newer.is_current        = true
       );
