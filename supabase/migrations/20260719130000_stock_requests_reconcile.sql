-- 20260719130000_stock_requests_reconcile.sql
-- Reconcile committed migrations with prod. The `stock_requests` table and its
-- `room_qr_request_stock` writer were applied to prod out-of-band (recorded in
-- schema_migrations as `stock_requests`, 2026-07-16) but the .sql was never committed.
-- This file recreates them EXACTLY as they exist in prod so a fresh database (CI's
-- migration check, a local `db reset`) matches, and so the lifecycle migration that
-- follows has a table to ALTER. It is idempotent (IF NOT EXISTS / OR REPLACE) so it is
-- a harmless no-op against prod, which already has these objects.
--
-- This is the PM-340 "satellites ask the hub" data model at its Slice-1 shape: one row
-- per ask (which room, which product, how many, who asked), guest-written through the
-- service-role seam, status a checked text domain (open/sent/canceled). The next migration
-- (stock_requests_lifecycle) evolves it into the full approve → send → receive lifecycle.

create table if not exists public.stock_requests (
  id                       uuid primary key default gen_random_uuid(),
  organization_id          uuid not null references public.organizations(id) on delete cascade,
  room_id                  uuid not null references public.rooms(id) on delete cascade,
  canonical_item_id        uuid not null,
  display_name             text not null,
  quantity                 integer not null check (quantity > 0),
  requested_by_name        text,
  status                   text not null default 'open'
                             check (status in ('open', 'sent', 'canceled')),
  fulfilled_by_transfer_id uuid references public.transfers(id) on delete set null,
  fulfilled_at             timestamptz,
  created_at               timestamptz not null default now()
);

create index if not exists stock_requests_org_idx
  on public.stock_requests (organization_id);
create index if not exists stock_requests_open_idx
  on public.stock_requests (organization_id, status) where status = 'open';
create index if not exists stock_requests_room_item_idx
  on public.stock_requests (organization_id, room_id, canonical_item_id);

alter table public.stock_requests enable row level security;

-- Members of the owning org can read requests; writes are RPC-only (no insert/update/
-- delete policy), exactly like the guest move/consume paths.
drop policy if exists stock_requests_select on public.stock_requests;
create policy stock_requests_select on public.stock_requests
  for select using (organization_id = current_organization_id());

-- The guest "ask the hub" writer: service-role only, room/org/name from the signed
-- grant, never the client. Requires the product to already be tracked in the scanned
-- room (you ask to replenish what you stock). Returns the new request id.
create or replace function public.room_qr_request_stock(
  p_org               uuid,
  p_room_id           uuid,
  p_canonical_item_id uuid,
  p_display_name      text,
  p_qty               integer,
  p_submitter         text
) returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_id      uuid;
  v_name    text := nullif(btrim(coalesce(p_submitter, '')), '');
  v_display text;
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'forbidden: service role only';
  end if;
  if p_qty is null or p_qty <= 0 then
    raise exception 'invalid: quantity must be positive';
  end if;
  if p_canonical_item_id is null then
    raise exception 'invalid: product required';
  end if;
  if not exists (
    select 1 from rooms
     where id = p_room_id and organization_id = p_org and qr_enabled = true
  ) then
    raise exception 'forbidden: room not found or QR disabled';
  end if;

  select display_name into v_display
    from inventory_items
   where organization_id = p_org and room_id = p_room_id
     and canonical_item_id = p_canonical_item_id and removed_at is null
   order by created_at
   limit 1;
  if v_display is null then
    raise exception 'invalid: that product is not stocked in this room';
  end if;

  insert into stock_requests
    (organization_id, room_id, canonical_item_id, display_name, quantity,
     requested_by_name, status)
    values (p_org, p_room_id, p_canonical_item_id,
            coalesce(nullif(btrim(p_display_name), ''), v_display),
            p_qty, v_name, 'open')
    returning id into v_id;
  return v_id;
end $$;

revoke all on function public.room_qr_request_stock(uuid, uuid, uuid, text, integer, text)
  from public, anon, authenticated;
