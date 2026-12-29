-- =============================================================================
-- 0051_vendor_universe
--
-- Adds discovery provenance and refresh tracking to the vendors table.
-- Note: the `tier` column was already added by 0030_pricing_cache_extension.
--
-- discovered_via — how the vendor entered the universe:
--   'onboarding'  = research agent during initial setup
--   'invoice'     = auto-grown from an approved invoice vendor name
--   'manual'      = user-added via Mate AI or settings page
--
-- verify_before_ordering — distinct from 0030's verify_seller; flags that
--   the caller should verify this vendor before placing an order (set true
--   for all tier-3 marketplaces and invoice-grown vendors until classified).
--
-- last_refreshed_at — stamped by the 6-month refresh cron so it can find
--   stale orgs and re-run discovery.
-- =============================================================================

do $$ begin
  alter table public.vendors
    add column discovered_via text
      check (discovered_via in ('onboarding', 'invoice', 'manual'));
exception when duplicate_column then null;
end $$;

do $$ begin
  alter table public.vendors
    add column verify_before_ordering boolean not null default false;
exception when duplicate_column then null;
end $$;

do $$ begin
  alter table public.vendors
    add column last_refreshed_at timestamptz;
exception when duplicate_column then null;
end $$;

create index if not exists vendors_tier_idx on public.vendors(organization_id, tier)
  where tier is not null;
