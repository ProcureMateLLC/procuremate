-- PM-327: per-location billing allowance.
--
-- The base plan ($250/mo) includes a workspace's first location. Each `locations`
-- row beyond `included_locations` is a paid add-on ($200/mo), billed as a
-- quantity-driven Stripe line item (see lib/stripe/location-addon.ts). A single
-- per-org integer expresses the allowance so support/sales can grant included
-- locations to a specific org without a package-system overhaul. Default 1 = the
-- current behavior (first building free, extras paid).

alter table organizations
  add column if not exists included_locations integer not null default 1;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'organizations_included_locations_nonneg'
  ) then
    alter table organizations
      add constraint organizations_included_locations_nonneg
      check (included_locations >= 0);
  end if;
end $$;

comment on column organizations.included_locations is
  'Locations included in the base plan; `locations` beyond this are billed at PER_BUILDING_MONTHLY_USD/mo each (PM-327).';
