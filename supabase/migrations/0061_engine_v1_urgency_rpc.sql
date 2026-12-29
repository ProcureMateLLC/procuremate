-- supabase/migrations/0054_engine_v1_urgency_rpc.sql
-- Engine v1 DB changes:
--   1. engine_upsert_savings_rec — add p_urgency_level, p_days_until_stockout, p_kind
--      (replaces hardcoded 'low', null, 'exact_match').
--   2. engine_update_rec_urgency — new service-role RPC for Stage 1 urgency sweep.
--      Updates urgency on an existing active rec; respects urgency_frozen flag.

-- ─── 1. Replace engine_upsert_savings_rec ──────────────────────────────────

-- Drop old grant before replacing (function signature changed).
drop function if exists public.engine_upsert_savings_rec(
  uuid, uuid, uuid, text, text, numeric, integer, numeric, numeric, numeric,
  numeric, numeric, text, jsonb, text
);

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
  p_urgency_level       urgency_level_t,
  p_days_until_stockout integer,
  p_kind                recommendation_kind_t,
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
  insert into vendors (organization_id, name, website, trust_score, in_universe)
  values (p_org, p_vendor_name, nullif(p_vendor_website, ''), 50, false)
  on conflict (organization_id, name)
    do update set updated_at = now()
  returning id into v_vendor;

  insert into vendor_prices (
    organization_id, vendor_id, inventory_item_id,
    unit_price, pack_size, shipping, is_current, source
  )
  values (
    p_org, v_vendor, p_inventory_item,
    p_unit_price, greatest(coalesce(p_pack_size, 1), 1), coalesce(p_shipping, 0), true,
    coalesce(p_source, 'engine v1')
  )
  returning id into v_price;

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
    p_est_annual_savings,
    coalesce(p_urgency_level, 'low'),
    p_days_until_stockout,
    coalesce(p_kind, 'exact_match'),
    p_why, p_shipping_impact, v_price,
    'active', now()
  )
  returning id into v_rec;

  return v_rec;
end;
$$;

revoke execute on function public.engine_upsert_savings_rec(
  uuid, uuid, uuid, text, text, numeric, integer, numeric, numeric, numeric,
  numeric, numeric, urgency_level_t, integer, recommendation_kind_t, text, jsonb, text
) from public, anon, authenticated;

grant execute on function public.engine_upsert_savings_rec(
  uuid, uuid, uuid, text, text, numeric, integer, numeric, numeric, numeric,
  numeric, numeric, urgency_level_t, integer, recommendation_kind_t, text, jsonb, text
) to service_role;

-- ─── 2. New engine_update_rec_urgency ──────────────────────────────────────

create or replace function public.engine_update_rec_urgency(
  p_org                 uuid,
  p_inventory_item      uuid,
  p_urgency             urgency_level_t,
  p_days_until_stockout integer
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  -- Conflict freeze: never escalate urgency when the item has an unresolved conflict.
  if exists (
    select 1 from inventory_items
     where id = p_inventory_item
       and organization_id = p_org
       and urgency_frozen = true
  ) then
    return;
  end if;

  update recommendations
     set urgency_level       = p_urgency,
         days_until_stockout = p_days_until_stockout,
         updated_at          = now()
   where organization_id    = p_org
     and inventory_item_id  = p_inventory_item
     and status             = 'active';
end;
$$;

revoke execute on function public.engine_update_rec_urgency(uuid, uuid, urgency_level_t, integer)
  from public, anon, authenticated;
grant execute on function public.engine_update_rec_urgency(uuid, uuid, urgency_level_t, integer)
  to service_role;
