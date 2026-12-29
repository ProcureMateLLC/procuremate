-- =============================================================================
-- 0041_engine_upsert_savings_rec — service-role write path for the Buy Agent v0.
--
-- `recommendations` is deny-direct-write (recommendations_no_direct_writes +
-- authenticated INSERT revoked in 0031), so the price-research agent writes
-- through this one auditable function. It atomically:
--   (1) upserts the discovered vendor as NON-curated (in_universe = false), so
--       it never pollutes the Vendor-Universe model — the discovery agent reconciles
--       in_universe=false rows later (see 2026-05-24-buy-agent-v0-design.md §2).
--   (2) caches the researched price in vendor_prices (is_current; trigger demotes
--       prior rows for that vendor+item).
--   (3) supersedes any prior active rec for the item, then inserts the new one.
--
-- service-role only — matches the engine_* convention (revoked from
-- public/anon/authenticated). A service-role caller has no auth.uid()/org, so it
-- trusts p_org, which the calling route stamps from the user session.
-- =============================================================================

create or replace function public.engine_upsert_savings_rec(
  p_org                 uuid,
  p_inventory_item      uuid,
  p_canonical_item      uuid,
  p_vendor_name         text,
  p_vendor_website      text,
  p_unit_price          numeric,
  p_pack_size           integer,
  p_shipping            numeric,
  p_taxes_fees          numeric,
  p_landed_cost         numeric,
  p_current_unit_price  numeric,
  p_est_annual_savings  numeric,
  p_why                 text,
  p_shipping_impact     jsonb,
  p_source              text
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_vendor   uuid;
  v_price    uuid;
  v_rec      uuid;
begin
  -- (1) vendor: upsert by (org, name). Never downgrade an existing curated
  -- vendor — on conflict we only touch updated_at and keep its in_universe/tier.
  insert into vendors (organization_id, name, website, trust_score, in_universe)
  values (p_org, p_vendor_name, nullif(p_vendor_website, ''), 50, false)
  on conflict (organization_id, name)
    do update set updated_at = now()
  returning id into v_vendor;

  -- (2) price cache (latest wins; vendor_prices_demote_old trigger handles is_current).
  insert into vendor_prices (
    organization_id, vendor_id, inventory_item_id,
    unit_price, pack_size, shipping, is_current, source
  )
  values (
    p_org, v_vendor, p_inventory_item,
    p_unit_price, greatest(coalesce(p_pack_size, 1), 1), coalesce(p_shipping, 0), true,
    coalesce(p_source, 'buy-agent v0 research')
  )
  returning id into v_price;

  -- (3) supersede any prior active rec for this item, then insert the new one.
  update recommendations
     set status = 'expired', updated_at = now()
   where organization_id = p_org
     and inventory_item_id = p_inventory_item
     and status = 'active';

  insert into recommendations (
    organization_id, inventory_item_id, canonical_item_id,
    suggested_vendor_id, current_vendor_id,
    current_unit_price, suggested_unit_price,
    suggested_shipping, suggested_taxes_fees, suggested_landed_cost,
    est_annual_savings, urgency_level, days_until_stockout,
    kind, why, shipping_impact, price_source_id,
    status, last_verified_at
  )
  values (
    p_org, p_inventory_item, p_canonical_item,
    v_vendor, null,
    p_current_unit_price, p_unit_price,
    coalesce(p_shipping, 0), coalesce(p_taxes_fees, 0), p_landed_cost,
    p_est_annual_savings, 'low', null,
    'exact_match', p_why, p_shipping_impact, v_price,
    'active', now()
  )
  returning id into v_rec;

  return v_rec;
end;
$$;

revoke execute on function public.engine_upsert_savings_rec(
  uuid, uuid, uuid, text, text, numeric, integer, numeric, numeric, numeric,
  numeric, numeric, text, jsonb, text
) from public, anon, authenticated;

grant execute on function public.engine_upsert_savings_rec(
  uuid, uuid, uuid, text, text, numeric, integer, numeric, numeric, numeric,
  numeric, numeric, text, jsonb, text
) to service_role;
