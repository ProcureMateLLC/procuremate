-- =============================================================================
-- Retailer ordering — the execution layer for the Restock board.
--
-- Records the EXTERNAL transaction, which has no home in the schema today: no
-- provider order id, tracking number, carrier, or actually-charged total exists
-- anywhere. This does NOT duplicate `recommendations` — that table remains the
-- buy -> receive -> reconcile lifecycle (20260630170000, "no new table"); these
-- tables hang off it and record what a retailer actually did.
--
-- One provider order carries N products but a recommendation is per-item, so a
-- header/line pair is required.
--
-- Payment model: orders are placed on the CUSTOMER'S OWN retailer account, so
-- ProcureMate never handles money for goods and stores no retailer password —
-- only the provider's opaque managed-account handle.
-- =============================================================================

do $$ begin
  create type retailer_order_status_t as enum
    ('pending', 'placing', 'placed', 'failed', 'cancelled');
exception when duplicate_object then null; end $$;

-- --- Connections -------------------------------------------------------------
-- credentials_cipher is reserved for the Amazon Business LWA refresh token and
-- uses the existing per-org AES-256-GCM seam (lib/utils/encryption.ts). It is
-- null for every Zinc row: the retailer password goes straight to Zinc and
-- never lands in our database.
create table if not exists retailer_connections (
  id                 uuid primary key default gen_random_uuid(),
  organization_id    uuid not null references organizations(id) on delete cascade,
  provider           text not null check (provider in ('zinc', 'amazon_business')),
  retailer           text not null,
  external_ref       text,
  credentials_cipher text,
  status             text not null default 'active'
                       check (status in ('active', 'needs_reauth', 'disabled')),
  last_verified_at   timestamptz,
  connected_by       uuid references users(id) on delete set null,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  unique (organization_id, provider, retailer)
);
create index if not exists retailer_connections_org_idx
  on retailer_connections (organization_id, status);

drop trigger if exists trg_retailer_connections_updated_at on retailer_connections;
create trigger trg_retailer_connections_updated_at before update on retailer_connections
  for each row execute function set_updated_at();

-- --- Orders ------------------------------------------------------------------
create table if not exists retailer_orders (
  id                uuid primary key default gen_random_uuid(),
  organization_id   uuid not null references organizations(id) on delete cascade,
  provider          text not null,
  retailer          text not null,
  provider_order_id text,
  -- Persisted BEFORE the outbound call: a key that lives only in memory is a
  -- key we cannot safely retry with if the process dies mid-flight.
  idempotency_key   text not null,
  status            retailer_order_status_t not null default 'pending',
  -- Snapshot, not a FK: a building's address changes, but what we shipped to
  -- must stay what we shipped to.
  ship_to           jsonb not null,
  max_price_cents   integer not null check (max_price_cents > 0),
  subtotal_cents    integer,
  tax_cents         integer,
  shipping_cents    integer,
  total_cents       integer,
  error             jsonb,
  placed_by         uuid references users(id) on delete set null,
  placed_at         timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  unique (organization_id, idempotency_key)
);
create index if not exists retailer_orders_org_status_idx
  on retailer_orders (organization_id, status, placed_at desc);
create index if not exists retailer_orders_provider_order_idx
  on retailer_orders (provider, provider_order_id);

drop trigger if exists trg_retailer_orders_updated_at on retailer_orders;
create trigger trg_retailer_orders_updated_at before update on retailer_orders
  for each row execute function set_updated_at();

create table if not exists retailer_order_lines (
  id                  uuid primary key default gen_random_uuid(),
  retailer_order_id   uuid not null references retailer_orders(id) on delete cascade,
  recommendation_id   uuid references recommendations(id) on delete set null,
  inventory_item_id   uuid not null references inventory_items(id) on delete cascade,
  product_url         text not null,
  retailer_product_id text,
  quantity            integer not null check (quantity > 0),
  unit_price_cents    integer not null check (unit_price_cents >= 0),
  status              text not null default 'pending',
  tracking_number     text,
  carrier             text,
  tracking_status     text,
  estimated_delivery  date,
  created_at          timestamptz not null default now()
);
create index if not exists retailer_order_lines_order_idx
  on retailer_order_lines (retailer_order_id);
create index if not exists retailer_order_lines_rec_idx
  on retailer_order_lines (recommendation_id);

-- --- Webhook dedupe ----------------------------------------------------------
-- Mirrors stripe_events (0063), including the subtle part: processed_at is
-- stamped only AFTER the handler completes, so a duplicate that was seen but
-- never finished processing gets reprocessed instead of being silently dropped
-- forever on the provider's retry.
create table if not exists zinc_events (
  id           text primary key,
  event        text not null,
  received_at  timestamptz not null default now(),
  processed_at timestamptz
);

-- --- Ship-to on buildings ----------------------------------------------------
-- Both ordering APIs require a structured address with postal code and phone.
-- `locations.address` is a single nullable freetext field, and `organizations`
-- has no postal code or phone at all.
alter table locations
  add column if not exists ship_to_name  text,
  add column if not exists address_line1 text,
  add column if not exists address_line2 text,
  add column if not exists city          text,
  add column if not exists state         text,
  add column if not exists postal_code   text,
  add column if not exists phone         text;

-- --- RLS ---------------------------------------------------------------------
-- Select-only for authenticated, org-scoped. All writes go through the
-- security definer RPCs below, matching the `recommendations` pattern.
alter table retailer_connections enable row level security;
alter table retailer_orders enable row level security;
alter table retailer_order_lines enable row level security;
alter table zinc_events enable row level security;

drop policy if exists retailer_connections_select on retailer_connections;
create policy retailer_connections_select on retailer_connections
  for select to authenticated using (organization_id = current_organization_id());

drop policy if exists retailer_orders_select on retailer_orders;
create policy retailer_orders_select on retailer_orders
  for select to authenticated using (organization_id = current_organization_id());

drop policy if exists retailer_order_lines_select on retailer_order_lines;
create policy retailer_order_lines_select on retailer_order_lines
  for select to authenticated using (
    exists (
      select 1 from retailer_orders o
      where o.id = retailer_order_lines.retailer_order_id
        and o.organization_id = current_organization_id()
    )
  );

-- No policy on zinc_events — service role only, like stripe_events.

revoke insert, update, delete on retailer_connections from authenticated;
revoke insert, update, delete on retailer_orders from authenticated;
revoke insert, update, delete on retailer_order_lines from authenticated;
revoke all on zinc_events from authenticated;

-- --- RPCs --------------------------------------------------------------------
-- Connection management reuses the existing recommendation.lifecycle capability
-- (owner + manager): whoever may advance an order lifecycle is exactly whoever
-- may connect the account that places it.
create or replace function retailer_connection_upsert(
  p_provider text,
  p_retailer text,
  p_external_ref text,
  p_credentials_cipher text default null
) returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := current_organization_id();
  v_id  uuid;
begin
  if v_org is null then raise exception 'forbidden: no organization'; end if;
  if not role_has_capability(auth.uid(), 'recommendation.lifecycle') then
    raise exception 'forbidden: capability';
  end if;
  if p_provider not in ('zinc', 'amazon_business') then
    raise exception 'invalid: unknown provider';
  end if;

  insert into retailer_connections
    (organization_id, provider, retailer, external_ref, credentials_cipher,
     status, last_verified_at, connected_by)
  values (v_org, p_provider, p_retailer, p_external_ref, p_credentials_cipher,
          'active', now(), auth.uid())
  on conflict (organization_id, provider, retailer) do update
    set external_ref       = excluded.external_ref,
        credentials_cipher = excluded.credentials_cipher,
        status             = 'active',
        last_verified_at   = now(),
        connected_by       = auth.uid()
  returning id into v_id;

  return v_id;
end; $$;

create or replace function retailer_connection_delete(p_id uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid := current_organization_id();
begin
  if not role_has_capability(auth.uid(), 'recommendation.lifecycle') then
    raise exception 'forbidden: capability';
  end if;
  delete from retailer_connections where id = p_id and organization_id = v_org;
  if not found then raise exception 'not found: connection'; end if;
end; $$;

-- Advance a recommendation once a provider has ACCEPTED the order.
-- Deliberately distinct from rec_lifecycle_mark_purchased, which jumps straight
-- to awaiting_receipt for the manual "I bought it elsewhere" path: an order a
-- retailer accepted is not yet in transit. This finally uses the 'purchased'
-- enum value, added in 20260630170000 and never set by any RPC until now.
create or replace function rec_lifecycle_mark_ordered(p_rec uuid, p_expected_qty integer)
returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid := current_organization_id();
begin
  if not role_has_capability(auth.uid(), 'recommendation.lifecycle') then
    raise exception 'forbidden: capability';
  end if;

  update recommendations
     set status       = 'purchased',
         purchased_at = now(),
         expected_qty = coalesce(p_expected_qty, expected_qty),
         updated_at   = now()
   where id = p_rec
     and organization_id = v_org
     and status = 'accepted';

  if not found then raise exception 'invalid: recommendation not in accepted state'; end if;
end; $$;

-- Service-role only: used by the webhook/cron when a provider fails or cancels
-- an order, so the user can retry. Takes the org explicitly because a webhook
-- has no session to derive it from.
create or replace function rec_lifecycle_revert_ordered(p_rec uuid, p_org uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  if auth.role() <> 'service_role' then
    raise exception 'forbidden: service role only';
  end if;

  update recommendations
     set status = 'accepted', purchased_at = null, updated_at = now()
   where id = p_rec
     and organization_id = p_org
     and status in ('purchased', 'awaiting_receipt');
end; $$;

-- Service-role only: the webhook advances an order to awaiting_receipt when
-- tracking appears. Counts still do not move — only the human Receiving
-- check-in does that.
create or replace function rec_lifecycle_mark_in_transit(p_rec uuid, p_org uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  if auth.role() <> 'service_role' then
    raise exception 'forbidden: service role only';
  end if;

  update recommendations
     set status = 'awaiting_receipt', updated_at = now()
   where id = p_rec
     and organization_id = p_org
     and status = 'purchased';
end; $$;

-- Postgres grants EXECUTE to PUBLIC by default, so revoking from `authenticated`
-- alone is a no-op that merely LOOKS like protection. Revoke from PUBLIC first,
-- then grant back only to the roles that should hold it. (The two service-role
-- functions also guard themselves in-body on auth.role(), but a grant that
-- silently does nothing is worse than no grant at all — it reads as a control.)
revoke execute on function retailer_connection_upsert(text, text, text, text) from public, anon;
revoke execute on function retailer_connection_delete(uuid) from public, anon;
revoke execute on function rec_lifecycle_mark_ordered(uuid, integer) from public, anon;
revoke execute on function rec_lifecycle_revert_ordered(uuid, uuid) from public, anon, authenticated;
revoke execute on function rec_lifecycle_mark_in_transit(uuid, uuid) from public, anon, authenticated;

grant execute on function retailer_connection_upsert(text, text, text, text) to authenticated;
grant execute on function retailer_connection_delete(uuid) to authenticated;
grant execute on function rec_lifecycle_mark_ordered(uuid, integer) to authenticated;
