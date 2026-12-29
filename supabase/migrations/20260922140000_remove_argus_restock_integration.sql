-- Remove the Argus Target purchasing integration (20260909200324). The separate
-- checkout service it fed was never deployed and Zinc already places Target
-- orders on the customer's own account, so the table, the two RPCs and the
-- three intent columns exist for nothing. Forward-only anti-migration: guarded
-- so it aborts if any row ever used them, and it restores the PM-485 body of
-- retailer_order_sync_purchase (20260909162213) without the Argus early return.
set lock_timeout = '5s';

do $$ begin
  if exists (select 1 from public.argus_restock_rules)
     or exists (select 1 from public.retailer_orders where provider = 'argus') then
    raise exception 'Argus removal requires review: rows reference the integration';
  end if;
end $$;

drop function public.argus_order_prepare(uuid, uuid, integer, integer, integer, text);
drop function public.argus_order_apply(uuid, text, timestamptz, jsonb);
drop table public.argus_restock_rules;

alter table public.retailer_orders
  drop column provider_request,
  drop column argus_state,
  drop column argus_updated_at;

create or replace function public.retailer_order_sync_purchase() returns trigger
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
