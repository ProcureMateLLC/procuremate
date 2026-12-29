-- Argus v1: one approved Target product per durable intent. Existing Zinc rows
-- and Receiving remain intact. Reversible by disabling rules/dispatch and
-- restoring functions; retain populated order audit fields during rollback.
set lock_timeout = '5s';

-- Provisioned by the operator that owns the Argus account/profile bundle.
-- End users may read approvals, never bind themselves to an arbitrary account.
create table public.argus_restock_rules (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  inventory_item_id uuid not null references public.inventory_items(id) on delete cascade,
  location_id uuid not null references public.locations(id) on delete cascade,
  vendor_id uuid not null references public.vendors(id),
  enabled boolean not null default false,
  live_enabled boolean not null default false,
  account_id text not null check (length(account_id) between 1 and 256),
  shipping_profile_id text not null check (length(shipping_profile_id) between 1 and 256),
  payment_profile_id text not null check (length(payment_profile_id) between 1 and 256),
  shipping_label text not null,
  payment_label text not null,
  ship_to jsonb not null check (jsonb_typeof(ship_to) = 'object'),
  tcin text not null check (tcin ~ '^[0-9]{5,12}$'),
  variant jsonb not null default '{}' check (jsonb_typeof(variant) = 'object'),
  seller text not null check (length(seller) between 1 and 200),
  pack_size integer not null default 1 check (pack_size between 1 and 10000),
  max_quantity integer not null default 20 check (max_quantity between 1 and 20),
  max_unit_price_cents integer not null check (max_unit_price_cents > 0),
  max_order_total_cents integer not null check (max_order_total_cents > 0),
  created_at timestamptz not null default now(),
  unique (organization_id, inventory_item_id, location_id, tcin)
);
alter table public.argus_restock_rules enable row level security;
create policy argus_rules_org_read on public.argus_restock_rules for select to authenticated
  using (organization_id = (select public.current_organization_id()));
revoke all on public.argus_restock_rules from public, anon, authenticated;
grant select on public.argus_restock_rules to authenticated;
grant all on public.argus_restock_rules to service_role;
create index argus_rules_item_idx on public.argus_restock_rules(inventory_item_id);
create index argus_rules_location_idx on public.argus_restock_rules(location_id);
create index argus_rules_vendor_idx on public.argus_restock_rules(vendor_id);

alter table public.retailer_orders
  add column provider_request jsonb,
  add column argus_state text check (argus_state in ('QUEUED','VALIDATING','READY','SUBMITTING',
    'CONFIRMED','CONFIRMATION_PENDING','DRY_RUN_COMPLETED','OUT_OF_STOCK','POLICY_REJECTED','FAILED','CANCELLED')),
  add column argus_updated_at timestamptz;

create function public.argus_order_prepare(
  p_rule uuid, p_key uuid, p_quantity integer, p_unit_price integer, p_max_total integer, p_mode text
) returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := current_organization_id();
  v_rule argus_restock_rules%rowtype;
  v_order retailer_orders%rowtype;
  v_location locations%rowtype;
  v_ship jsonb;
  v_now timestamptz := now();
  v_id uuid := gen_random_uuid();
  v_key text;
  v_intent jsonb;
begin
  if v_org is null or not coalesce(role_has_capability(auth.uid(), 'recommendation.lifecycle'), false) then
    raise exception 'forbidden: capability' using errcode = '42501';
  end if;
  select * into v_rule from argus_restock_rules where id = p_rule and organization_id = v_org;
  if not found then raise exception 'invalid: Argus rule'; end if;
  if p_key is null then raise exception 'invalid: request key'; end if;
  v_key := 'argus:' || p_key::text || ':' || p_rule::text;
  -- Serialize different request keys too: changing quantity, refreshing, or a
  -- new day must never create a replacement while a checkout is unresolved.
  perform pg_advisory_xact_lock(hashtextextended(v_org::text || ':' || v_rule.inventory_item_id::text, 0));
  select * into v_order from retailer_orders where organization_id = v_org and idempotency_key = v_key;
  if found then
    if (v_order.provider_request #>> '{product,quantity}')::integer is distinct from p_quantity
      or (v_order.provider_request #>> '{policy,maxUnitPriceCents}')::integer is distinct from p_unit_price
      or v_order.max_price_cents is distinct from p_max_total
      or v_order.provider_request->>'executionMode' is distinct from p_mode then
      raise exception 'invalid: idempotency conflict';
    end if;
    return jsonb_build_object('id',v_order.id,'intent',v_order.provider_request,'state',v_order.argus_state);
  end if;
  if not v_rule.enabled or p_mode is null or p_mode not in ('DRY_RUN','LIVE')
    or (p_mode = 'LIVE' and not v_rule.live_enabled) then raise exception 'invalid: Argus rule disabled'; end if;
  if p_quantity is null or p_quantity not between 1 and v_rule.max_quantity
    or p_unit_price is null or p_unit_price not between 1 and v_rule.max_unit_price_cents
    or p_max_total is null or p_max_total not between 1 and v_rule.max_order_total_cents
    or p_quantity::bigint * p_unit_price > p_max_total then raise exception 'invalid: Argus spending limits'; end if;
  if not exists (select 1 from inventory_items where id = v_rule.inventory_item_id and organization_id = v_org and removed_at is null)
    or not exists (select 1 from vendors where id = v_rule.vendor_id and organization_id = v_org and not verify_before_ordering) then
    raise exception 'invalid: Argus item or seller';
  end if;
  select * into v_location from locations where id = v_rule.location_id and organization_id = v_org;
  if not found then raise exception 'invalid: Argus location'; end if;
  v_ship := jsonb_build_object('name',coalesce(nullif(btrim(v_location.ship_to_name),''),btrim(v_location.name)),
    'line1',nullif(btrim(v_location.address_line1),''),'line2',nullif(btrim(v_location.address_line2),''),
    'city',nullif(btrim(v_location.city),''),'state',nullif(btrim(v_location.state),''),
    'postalCode',nullif(btrim(v_location.postal_code),''),'phone',nullif(btrim(v_location.phone),''));
  if v_ship is distinct from v_rule.ship_to then raise exception 'invalid: Argus delivery profile changed'; end if;
  if exists (select 1 from retailer_order_lines l join retailer_orders o on o.id = l.retailer_order_id
    left join recommendations r on r.id = l.recommendation_id
    where o.organization_id = v_org and l.inventory_item_id = v_rule.inventory_item_id
      and (o.status in ('pending','placing') or (o.status = 'placed' and (r.id is null or r.status in ('purchased','awaiting_receipt'))))) then
    raise exception 'invalid: purchase already pending';
  end if;
  v_intent := jsonb_build_object('purchaseIntentId',v_id::text,'restockRuleId',v_rule.id::text,
    'accountId',v_rule.account_id,'authorizedBy',auth.uid()::text,
    'authorizedAt',to_char(v_now at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'expiresAt',to_char((v_now + interval '15 minutes') at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'executionMode',p_mode,'product',jsonb_build_object('tcin',v_rule.tcin,'quantity',p_quantity,
      'variant',v_rule.variant,'approvedSellers',jsonb_build_array(v_rule.seller)),
    'policy',jsonb_build_object('maxUnitPriceCents',p_unit_price,'maxOrderTotalCents',p_max_total,'allowedFulfillment',jsonb_build_array('SHIPPING')),
    'shippingProfileId',v_rule.shipping_profile_id,'paymentProfileId',v_rule.payment_profile_id);
  insert into retailer_orders(id,organization_id,provider,retailer,idempotency_key,ship_to,max_price_cents,placed_by,provider_request,argus_state)
    values(v_id,v_org,'argus','target',v_key,v_ship,p_max_total,auth.uid(),v_intent,'QUEUED');
  insert into retailer_order_lines(retailer_order_id,inventory_item_id,vendor_id,product_url,retailer_product_id,quantity,pack_size,unit_price_cents,line_position)
    values(v_id,v_rule.inventory_item_id,v_rule.vendor_id,'https://www.target.com/p/-/A-' || v_rule.tcin,v_rule.tcin,p_quantity,v_rule.pack_size,p_unit_price,0);
  return jsonb_build_object('id',v_id,'intent',v_intent,'state','QUEUED');
end;
$$;
revoke all on function public.argus_order_prepare(uuid,uuid,integer,integer,integer,text) from public, anon, service_role;
grant execute on function public.argus_order_prepare(uuid,uuid,integer,integer,integer,text) to authenticated;

-- Only the trusted connector applies provider evidence. Row lock + provider
-- timestamp prevent stale concurrent polls from regressing a final outcome.
create function public.argus_order_apply(p_order uuid,p_state text,p_seen timestamptz,p_totals jsonb default null)
returns void language plpgsql security definer set search_path = public as $$
declare v_order retailer_orders%rowtype; v_status retailer_order_status_t;
begin
  select * into v_order from retailer_orders where id = p_order and provider = 'argus' for update;
  if not found then raise exception 'invalid: Argus order'; end if;
  if p_state is null or p_state not in ('QUEUED','VALIDATING','READY','SUBMITTING','CONFIRMED','CONFIRMATION_PENDING',
    'DRY_RUN_COMPLETED','OUT_OF_STOCK','POLICY_REJECTED','FAILED','CANCELLED') or p_seen is null then raise exception 'invalid: Argus state'; end if;
  if v_order.argus_state in ('CONFIRMED','DRY_RUN_COMPLETED','OUT_OF_STOCK','POLICY_REJECTED','FAILED','CANCELLED') then return; end if;
  if v_order.argus_updated_at is not null and p_seen <= v_order.argus_updated_at then return; end if;
  if p_state = 'CONFIRMED' and v_order.provider_request->>'executionMode' <> 'LIVE' then raise exception 'invalid: dry run confirmation'; end if;
  v_status := case when p_state = 'CONFIRMED' then 'placed'::retailer_order_status_t
    when p_state in ('CANCELLED','DRY_RUN_COMPLETED') then 'cancelled'::retailer_order_status_t
    when p_state in ('OUT_OF_STOCK','POLICY_REJECTED','FAILED') then 'failed'::retailer_order_status_t
    when p_state = 'QUEUED' then 'pending'::retailer_order_status_t else 'placing'::retailer_order_status_t end;
  update retailer_orders set status = v_status, provider_order_id = case
    when p_state = 'CONFIRMED' and p_totals->>'orderNumber' ~ '^[0-9]{5,30}$' then p_totals->>'orderNumber' else id::text end,
    argus_state = p_state, argus_updated_at = p_seen,
    subtotal_cents = (p_totals->>'subtotalCents')::integer, tax_cents = (p_totals->>'taxCents')::integer,
    shipping_cents = (p_totals->>'shippingCents')::integer, total_cents = (p_totals->>'totalCents')::integer,
    error = null where id = p_order;
end;
$$;
revoke all on function public.argus_order_apply(uuid,text,timestamptz,jsonb) from public,anon,authenticated;
grant execute on function public.argus_order_apply(uuid,text,timestamptz,jsonb) to service_role;

-- Queued/dry-run Argus work is not purchased stock.
create or replace function public.retailer_order_sync_purchase() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_line retailer_order_lines%rowtype;
  v_rec uuid;
begin
  if new.provider = 'argus' and new.status <> 'placed' then return new; end if;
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
