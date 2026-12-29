-- Tighten organizations.included_locations to require at least 1.
--
-- The base plan always includes the first location, so the allowance must be >= 1.
-- A value of 0 would make location #1 a paid add-on — double-billing the base fee
-- plus one add-on unit (Stripe audit finding 11). The pure billing math already
-- clamps this (lib/billing/locations.ts `paidLocationQuantity`), but this constraint
-- makes bad data unrepresentable at the source.
--
-- Replaces the looser `>= 0` check. Safe: the column is NOT NULL default 1 and no
-- existing row is below 1 (verified before applying). Applied to prod via MCP as
-- version 20260719211856.

alter table public.organizations
  drop constraint if exists organizations_included_locations_nonneg;

alter table public.organizations
  add constraint organizations_included_locations_min1
  check (included_locations >= 1);
