-- PM-254 + PM-257: cost columns + spend events for the Reports reframe.
--
-- Everything here is additive and nullable. The two new columns inherit their
-- parent tables' existing org-scoped RLS (no policy changes needed); spend_events
-- is a new org-scoped table with its own policies mirroring the invoices pattern
-- (organization_id = current_organization_id()).

-- PM-254 — per-invoice category (unblocks the Spend report's by-category cut) and
-- per-item unit cost (unblocks per-item $ in Usage + manual price entry).
alter table public.invoices add column if not exists category text;
alter table public.inventory_items add column if not exists unit_cost numeric(12, 2);

-- PM-257 — spend events. A purchase signal recorded when a recommendation is
-- accepted: the founder model treats accepting a rec as a purchase, so the Spend
-- report counts it at the rec's real unit price alongside invoices. One row per
-- signal, org-scoped. `amount` is the recorded spend (unit price × quantity when
-- known, else the unit price as a one-unit estimate).
create table if not exists public.spend_events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete cascade,
  inventory_item_id uuid references public.inventory_items (id) on delete set null,
  canonical_item_id uuid,
  recommendation_id uuid references public.recommendations (id) on delete set null,
  item_name text,
  vendor_name text,
  category text,
  unit_price numeric(12, 2),
  quantity numeric(12, 2),
  amount numeric(12, 2),
  source text not null check (source in ('rec_accepted')),
  occurred_at timestamptz not null default now(),
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now()
);

-- Spend report reads the last ~6 months by org, newest first; category cut groups
-- by (org, category). Index both access paths.
create index if not exists spend_events_org_occurred_idx
  on public.spend_events (organization_id, occurred_at desc);
create index if not exists spend_events_org_category_idx
  on public.spend_events (organization_id, category);

alter table public.spend_events enable row level security;

-- Members read and insert their own org's spend events (same shape as invoices).
drop policy if exists spend_events_select on public.spend_events;
create policy spend_events_select on public.spend_events
  for select to authenticated
  using (organization_id = public.current_organization_id());

drop policy if exists spend_events_insert on public.spend_events;
create policy spend_events_insert on public.spend_events
  for insert to authenticated
  with check (organization_id = public.current_organization_id());

grant select, insert on public.spend_events to authenticated;
