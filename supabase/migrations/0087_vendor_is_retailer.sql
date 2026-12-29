-- 0087: non-retailer vendor gate.
--
-- The buy-agent research pipeline verifies that a cited page LOOKS like a
-- product listing, but nothing checks the merchant is real. A hacked WordPress
-- site with an injected fake storefront page ("FinOps Weekly" selling Tide)
-- passes every shape check. The Haiku vendor classifier now also judges
-- whether the vendor is an actual merchant storefront; vendors judged not to
-- be get is_retailer = false, their cached prices are purged by the sweep,
-- and the buy board never shows them.
--
-- Idempotent on purpose: this DDL may be applied out-of-band before the
-- migration ledger catches up.

alter table public.vendors
  add column if not exists is_retailer boolean;

comment on column public.vendors.is_retailer is
  'null = unknown (assumed retailer); false = classifier judged this is not a real merchant storefront (blog/newsletter/spam page) — its prices are purged and never shown.';
