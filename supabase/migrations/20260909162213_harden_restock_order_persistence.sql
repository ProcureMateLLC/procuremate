-- PM-485: save a checkout atomically and carry its real pack quantities through
-- to Receiving. No inventory counts are changed by provider confirmation.
-- Reversible: restore prior functions/drop the added trigger and columns.
-- Short metadata locks only; defaults do not rewrite tables on PG17.
set lock_timeout = '5s';

alter table public.retailer_order_lines
  add column pack_size integer not null default 1 check (pack_size > 0),
  add column line_position integer not null default 0 check (line_position >= 0),
  add column vendor_id uuid references public.vendors(id);

-- Only the signed-in manager can prepare a cart. Neither tenant nor actor is
-- supplied by the caller. A failed line rolls back the entire order header.
create function public.retailer_order_prepare(
  p_connection uuid, p_key text, p_ship_to jsonb, p_max_price integer, p_lines jsonb
) returns table (id uuid, status public.retailer_order_status_t, provider_order_id text)
language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := current_organization_id();
  v_connection retailer_connections%rowtype;
  v_order retailer_orders%rowtype;
  v_line jsonb;
  v_item inventory_items%rowtype;
  v_rec recommendations%rowtype;
  v_vendor uuid;
  v_position integer := 0;
begin
  if v_org is null or not coalesce(role_has_capability(auth.uid(), 'recommendation.lifecycle'), false) then
    raise exception 'forbidden: capability' using errcode = '42501';
  end if;
  select * into v_connection from retailer_connections
    where retailer_connections.id = p_connection and organization_id = v_org
      and provider = 'zinc' and retailer_connections.status = 'active';
  if not found then raise exception 'invalid: connection'; end if;
  if p_key is null or length(p_key) not between 1 and 100 or p_max_price is null or p_max_price <= 0
     or jsonb_typeof(p_ship_to) is distinct from 'object'
     or jsonb_typeof(p_lines) is distinct from 'array' then
    raise exception 'invalid: order';
  end if;
  if jsonb_array_length(p_lines) not between 1 and 50 then raise exception 'invalid: lines'; end if;

  insert into retailer_orders (organization_id, provider, retailer, idempotency_key, ship_to, max_price_cents, placed_by)
    values (v_org, v_connection.provider, v_connection.retailer, p_key, p_ship_to, p_max_price, auth.uid())
    on conflict (organization_id, idempotency_key) do nothing returning * into v_order;
  if not found then
    select * into strict v_order from retailer_orders o
      where o.organization_id = v_org and o.idempotency_key = p_key;
    return query select v_order.id, v_order.status, v_order.provider_order_id;
    return;
  end if;

  for v_line in select value from jsonb_array_elements(p_lines) loop
    select * into v_item from inventory_items
      where inventory_items.id = (v_line->>'inventoryItemId')::uuid
        and organization_id = v_org and removed_at is null;
    if not found then raise exception 'invalid: inventory item'; end if;
    v_rec := null;
    if v_line->>'recommendationId' is not null then
      select * into v_rec from recommendations
        where recommendations.id = (v_line->>'recommendationId')::uuid
          and organization_id = v_org and inventory_item_id = v_item.id
          and recommendations.status in ('active', 'accepted');
      if not found then raise exception 'invalid: recommendation'; end if;
    end if;
    v_vendor := coalesce((v_line->>'vendorId')::uuid, v_rec.suggested_vendor_id);
    if not exists (select 1 from vendors where vendors.id = v_vendor and organization_id = v_org) then
      raise exception 'invalid: vendor';
    end if;
    if exists (select 1 from vendors where vendors.id = v_vendor and verify_before_ordering) then
      raise exception 'invalid: vendor requires verification';
    end if;
    if (v_line->>'quantity')::integer not between 1 and 100
       or coalesce((v_line->>'packSize')::integer, 1) not between 1 and 10000
       or (v_line->>'unitPriceCents')::integer < 0 then
      raise exception 'invalid: line quantity or price';
    end if;
    insert into retailer_order_lines (retailer_order_id, recommendation_id, inventory_item_id,
      vendor_id, product_url, retailer_product_id, quantity, pack_size, unit_price_cents, line_position)
    values (v_order.id, v_rec.id, v_item.id, v_vendor, v_line->>'productUrl',
      v_line->>'retailerProductId', (v_line->>'quantity')::integer,
      coalesce((v_line->>'packSize')::integer, 1), (v_line->>'unitPriceCents')::integer, v_position);
    v_position := v_position + 1;
  end loop;
  return query select v_order.id, v_order.status, v_order.provider_order_id;
end;
$$;
revoke all on function public.retailer_order_prepare(uuid, text, jsonb, integer, jsonb) from public, anon, service_role;
grant execute on function public.retailer_order_prepare(uuid, text, jsonb, integer, jsonb) to authenticated;

-- Provider state and purchase lifecycle commit together. This also repairs the
-- lifecycle on webhook/cron replay, without impersonating a signed-in user.
create function public.retailer_order_sync_purchase() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_line retailer_order_lines%rowtype;
  v_rec uuid;
begin
  if new.provider_order_id is null or new.status not in ('pending', 'placing', 'placed') then return new; end if;
  for v_line in select * from retailer_order_lines where retailer_order_id = new.id order by line_position, id loop
    if v_line.recommendation_id is null and v_line.vendor_id is not null then
      insert into recommendations (organization_id, inventory_item_id, canonical_item_id,
        suggested_vendor_id, suggested_unit_price, suggested_landed_cost, kind, why, source_url,
        status, approved_by, approved_at, accepted_at, purchased_at, expected_qty)
      select new.organization_id, i.id, i.canonical_item_id, v_line.vendor_id,
        v_line.unit_price_cents::numeric / 100 / v_line.pack_size,
        v_line.unit_price_cents::numeric / 100 / v_line.pack_size,
        'exact_match', 'Purchased through Restock', v_line.product_url,
        'purchased', new.placed_by, now(), now(), now(), v_line.quantity * v_line.pack_size
      from inventory_items i where i.id = v_line.inventory_item_id and i.organization_id = new.organization_id
      returning id into v_rec;
      update retailer_order_lines set recommendation_id = v_rec where id = v_line.id;
    end if;
  end loop;
  update recommendations r set status = 'purchased', purchased_at = now(),
    approved_by = coalesce(r.approved_by, new.placed_by), approved_at = coalesce(r.approved_at, now()),
    accepted_at = coalesce(r.accepted_at, now()), expected_qty = l.units, updated_at = now()
  from (select recommendation_id, sum(quantity * pack_size)::integer as units
    from retailer_order_lines where retailer_order_id = new.id group by recommendation_id) l
  where r.id = l.recommendation_id and r.organization_id = new.organization_id and r.status in ('active', 'accepted');
  return new;
end;
$$;
revoke all on function public.retailer_order_sync_purchase() from public, anon, authenticated, service_role;
create trigger retailer_order_sync_purchase after update of provider_order_id, status on public.retailer_orders
  for each row execute function public.retailer_order_sync_purchase();

-- Public/anon defaults are broad on Supabase. Explicitly close every write path
-- on these SELECT-only tables, including TRUNCATE which does not invoke RLS.
revoke all on public.retailer_connections, public.retailer_orders, public.retailer_order_lines, public.zinc_events from anon;
revoke insert, update, delete, truncate, references, trigger on public.retailer_connections, public.retailer_orders, public.retailer_order_lines from authenticated;
revoke all on public.zinc_events from authenticated;
