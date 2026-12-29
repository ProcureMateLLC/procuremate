-- =============================================================================
-- 0030_pricing_cache_extension — extend vendor_prices to also hold researched
-- prices keyed on canonical_item_id (org-NULL means cross-org research cache).
-- Adds vendor universe columns to vendors.
-- =============================================================================

alter table vendor_prices
  add column canonical_item_id uuid null references canonical_items(id),
  alter column inventory_item_id drop not null,
  add constraint vendor_prices_target_check
    check (canonical_item_id is not null or inventory_item_id is not null);

create index vendor_prices_canonical_idx
  on vendor_prices(canonical_item_id, is_current desc, quoted_at desc)
  where canonical_item_id is not null;

alter table vendors
  add column tier            smallint null check (tier in (1, 2, 3)),
  add column in_universe     boolean not null default false,
  add column verify_seller   boolean not null default false;

create index vendors_in_universe_idx
  on vendors(organization_id, tier) where in_universe;

create or replace function price_is_stale(p_quoted_at timestamptz, p_org uuid)
returns boolean language sql stable as $$
  select p_quoted_at < now() - (
    select coalesce((value #>> '{}')::interval, '14 days'::interval)
      from org_settings
     where organization_id = p_org and key = 'recommendation.stale_window'
  )
$$;
