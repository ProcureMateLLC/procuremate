-- 0074_engine_cache_vendor_price — cache a researched price WITHOUT writing a
-- recommendation. Used when research finds a valid offer that does not beat the
-- baseline (no saving): we still want the price in vendor_prices so the Buy board
-- can show "price found, no cheaper option yet" and the item page can chart it.
--
-- Mirrors steps (1) vendor upsert + (2) vendor_prices insert from
-- engine_upsert_savings_rec (0061), minus the recommendations write.
-- service-role only — matches the engine_* convention.

create or replace function public.engine_cache_vendor_price(
  p_org             uuid,
  p_inventory_item  uuid,
  p_vendor_name     text,
  p_vendor_website  text,
  p_unit_price      numeric,
  p_pack_size       integer,
  p_shipping        numeric,
  p_source          text
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_vendor uuid;
  v_price  uuid;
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
    coalesce(p_source, 'engine v1 cache')
  )
  returning id into v_price;

  return v_price;
end;
$$;

revoke execute on function public.engine_cache_vendor_price(
  uuid, uuid, text, text, numeric, integer, numeric, text
) from public, anon, authenticated;

grant execute on function public.engine_cache_vendor_price(
  uuid, uuid, text, text, numeric, integer, numeric, text
) to service_role;
