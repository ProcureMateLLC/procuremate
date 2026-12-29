-- =============================================================================
-- Vendor catalogue + per-item pricing snapshots. Backing for /restock page.
--
-- vendors: per-org list of suppliers the user buys from. trust_score is 0-100,
-- default_lead_days is the typical ETA used until we observe real cycle time.
--
-- vendor_prices: time-stamped price snapshots for each (vendor, inventory_item).
-- We keep history (no upsert) so we can chart price changes; the "current" price
-- is the latest row by quoted_at, surfaced via is_current.
-- =============================================================================

create table public.vendors (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  name text not null,
  website text,
  contact_email text,
  notes text,
  trust_score smallint not null default 80
    check (trust_score between 0 and 100),
  default_lead_days smallint not null default 3
    check (default_lead_days between 0 and 90),
  is_default boolean not null default false,
  created_by uuid references public.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, name)
);

create index vendors_org_idx on public.vendors(organization_id, name);

create table public.vendor_prices (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  vendor_id uuid not null references public.vendors(id) on delete cascade,
  inventory_item_id uuid not null references public.inventory_items(id) on delete cascade,
  unit_price numeric(10, 2) not null check (unit_price >= 0),
  pack_size integer not null default 1 check (pack_size > 0),
  shipping numeric(10, 2) not null default 0 check (shipping >= 0),
  currency text not null default 'USD',
  is_current boolean not null default true,
  quoted_at timestamptz not null default now(),
  source text,
  notes text,
  created_at timestamptz not null default now()
);

create index vendor_prices_item_idx
  on public.vendor_prices(inventory_item_id, is_current desc, quoted_at desc);
create index vendor_prices_vendor_idx
  on public.vendor_prices(vendor_id, quoted_at desc);
create index vendor_prices_org_idx
  on public.vendor_prices(organization_id, quoted_at desc);

alter table public.vendors enable row level security;
alter table public.vendor_prices enable row level security;

create policy "vendors_select" on public.vendors
  for select to authenticated
  using (organization_id = current_organization_id());
create policy "vendors_insert" on public.vendors
  for insert to authenticated
  with check (organization_id = current_organization_id());
create policy "vendors_update" on public.vendors
  for update to authenticated
  using (organization_id = current_organization_id())
  with check (organization_id = current_organization_id());
create policy "vendors_delete" on public.vendors
  for delete to authenticated
  using (organization_id = current_organization_id());

create policy "vendor_prices_select" on public.vendor_prices
  for select to authenticated
  using (organization_id = current_organization_id());
create policy "vendor_prices_insert" on public.vendor_prices
  for insert to authenticated
  with check (organization_id = current_organization_id());
create policy "vendor_prices_update" on public.vendor_prices
  for update to authenticated
  using (organization_id = current_organization_id())
  with check (organization_id = current_organization_id());
create policy "vendor_prices_delete" on public.vendor_prices
  for delete to authenticated
  using (organization_id = current_organization_id());

-- When a new price for (vendor, item) is inserted, demote prior is_current rows.
-- Lets the app always treat the latest insert as "the price right now."
create or replace function public.demote_old_vendor_prices()
returns trigger
language plpgsql
security invoker
set search_path = public
as $$
begin
  if new.is_current then
    update public.vendor_prices
       set is_current = false
     where vendor_id = new.vendor_id
       and inventory_item_id = new.inventory_item_id
       and id <> new.id
       and is_current;
  end if;
  return new;
end;
$$;

create trigger vendor_prices_demote_old
  after insert on public.vendor_prices
  for each row execute function public.demote_old_vendor_prices();

-- =============================================================================
-- vendor_offers_for_item: best-price-first list of current offers for an item.
-- Used by /restock when building the per-row vendor comparison.
-- =============================================================================
create or replace function public.vendor_offers_for_item(
  p_org uuid,
  p_item uuid
)
returns table (
  vendor_id uuid,
  vendor_name text,
  unit_price numeric,
  shipping numeric,
  pack_size integer,
  trust_score smallint,
  lead_days smallint,
  is_default boolean,
  quoted_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
begin
  if current_organization_id() <> p_org then
    raise exception 'forbidden';
  end if;

  return query
    select v.id,
           v.name,
           p.unit_price,
           p.shipping,
           p.pack_size,
           v.trust_score,
           v.default_lead_days,
           v.is_default,
           p.quoted_at
      from public.vendor_prices p
      join public.vendors v on v.id = p.vendor_id
     where p.organization_id = p_org
       and p.inventory_item_id = p_item
       and p.is_current
     order by (p.unit_price + p.shipping) asc, p.quoted_at desc;
end;
$$;

revoke execute on function public.vendor_offers_for_item(uuid, uuid) from public, anon;
grant execute on function public.vendor_offers_for_item(uuid, uuid) to authenticated, service_role;
