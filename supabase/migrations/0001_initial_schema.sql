-- =============================================================================
-- ProcureMate — initial schema
-- =============================================================================

create extension if not exists "uuid-ossp";
create extension if not exists "pgcrypto";

-- ----- enums --------------------------------------------------------------

create type vertical_t as enum (
  'homeless_shelter',
  'grocery_store',
  'pharmacy',
  'food_bank',
  'medical_clinic',
  'restaurant',
  'other'
);

create type plan_t as enum ('free', 'pro', 'enterprise');
create type user_role_t as enum ('owner', 'manager', 'staff');
create type camera_connection_t as enum ('rtsp', 'webcam', 'phone');
create type camera_status_t as enum ('active', 'paused', 'offline');
create type camera_event_status_t as enum ('auto_approved', 'needs_review', 'approved', 'rejected');
create type inventory_change_source_t as enum (
  'camera',
  'manual',
  'donated',
  'purchased',
  'grant_funded',
  'vendor_delivery',
  'internal_transfer',
  'customer_return',
  'sample',
  'return',
  'kitchen_use',
  'waste',
  'transfer',
  'unknown'
);
create type discrepancy_type_t as enum ('count_mismatch', 'unlogged_removal', 'ghost_item');
create type discrepancy_status_t as enum ('open', 'resolved', 'dismissed');
create type ocr_status_t as enum ('pending', 'in_progress', 'complete', 'failed');
create type review_status_t as enum ('pending', 'approved', 'rejected');

-- ----- organizations ------------------------------------------------------

create table organizations (
  id uuid primary key default uuid_generate_v4(),
  name text not null,
  vertical vertical_t not null,
  vertical_subtype text,
  size_metric text,
  city text,
  state text,
  plan plan_t not null default 'free',
  monitoring_paused boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- ----- users (mirrors auth.users) -----------------------------------------

create table users (
  id uuid primary key references auth.users(id) on delete cascade,
  organization_id uuid not null references organizations(id) on delete cascade,
  email text not null,
  name text,
  role user_role_t not null default 'owner',
  created_at timestamptz not null default now()
);
create index users_org_idx on users(organization_id);

-- ----- cameras ------------------------------------------------------------

create table cameras (
  id uuid primary key default uuid_generate_v4(),
  organization_id uuid not null references organizations(id) on delete cascade,
  label text not null,
  connection_type camera_connection_t not null,
  -- AES-encrypted JSON containing rtsp_url, username, password.
  -- Encrypted application-side; never select this column to a client.
  connection_credentials text,
  status camera_status_t not null default 'active',
  last_seen_at timestamptz,
  brand text,
  model text,
  created_at timestamptz not null default now()
);
create index cameras_org_idx on cameras(organization_id);

-- ----- zones --------------------------------------------------------------

create table zones (
  id uuid primary key default uuid_generate_v4(),
  camera_id uuid not null references cameras(id) on delete cascade,
  organization_id uuid not null references organizations(id) on delete cascade,
  label text not null,
  bounding_box jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index zones_camera_idx on zones(camera_id);
create index zones_org_idx on zones(organization_id);

-- ----- canonical items (global catalog) -----------------------------------

create table canonical_items (
  id uuid primary key default uuid_generate_v4(),
  canonical_name text not null,
  alt_names text[] not null default '{}',
  vertical vertical_t not null,
  category text not null,
  unit_of_measure text not null default 'each',
  identifiers jsonb,
  created_at timestamptz not null default now()
);
create index canonical_items_vertical_idx on canonical_items(vertical);
create index canonical_items_category_idx on canonical_items(category);
create index canonical_items_name_idx on canonical_items using gin (to_tsvector('english', canonical_name));

-- ----- inventory items (per-organization) ---------------------------------

create table inventory_items (
  id uuid primary key default uuid_generate_v4(),
  organization_id uuid not null references organizations(id) on delete cascade,
  canonical_item_id uuid references canonical_items(id),
  display_name text not null,
  category text,
  zone_id uuid references zones(id) on delete set null,
  quantity_on_hand integer not null default 0,
  reorder_point integer,
  -- {"donated": 42, "purchased": 10, ...}
  source_breakdown jsonb not null default '{}'::jsonb,
  last_updated_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);
create index inventory_items_org_idx on inventory_items(organization_id);
create index inventory_items_zone_idx on inventory_items(zone_id);

-- ----- camera events ------------------------------------------------------

create table camera_events (
  id uuid primary key default uuid_generate_v4(),
  camera_id uuid not null references cameras(id) on delete cascade,
  organization_id uuid not null references organizations(id) on delete cascade,
  triggered_at timestamptz not null,
  snapshot_url text,
  ai_raw_response jsonb,
  ai_confidence numeric(3, 2),
  detected_zone_id uuid references zones(id) on delete set null,
  status camera_event_status_t not null default 'auto_approved',
  reviewed_by uuid references users(id) on delete set null,
  reviewed_at timestamptz,
  created_at timestamptz not null default now()
);
create index camera_events_org_idx on camera_events(organization_id, triggered_at desc);
create index camera_events_status_idx on camera_events(organization_id, status);

-- ----- inventory changes (every quantity delta) ---------------------------

create table inventory_changes (
  id uuid primary key default uuid_generate_v4(),
  organization_id uuid not null references organizations(id) on delete cascade,
  inventory_item_id uuid not null references inventory_items(id) on delete cascade,
  camera_event_id uuid references camera_events(id) on delete set null,
  source inventory_change_source_t not null,
  quantity_delta integer not null,
  donor_name text,
  notes text,
  created_at timestamptz not null default now(),
  created_by uuid references users(id) on delete set null
);
create index inventory_changes_org_idx on inventory_changes(organization_id, created_at desc);
create index inventory_changes_item_idx on inventory_changes(inventory_item_id, created_at desc);

-- ----- donations ----------------------------------------------------------

create table donations (
  id uuid primary key default uuid_generate_v4(),
  organization_id uuid not null references organizations(id) on delete cascade,
  donor_name text not null,
  donation_date date not null,
  received_by uuid references users(id) on delete set null,
  notes text,
  total_items integer not null default 0,
  created_at timestamptz not null default now()
);
create index donations_org_idx on donations(organization_id, donation_date desc);

create table donation_line_items (
  id uuid primary key default uuid_generate_v4(),
  donation_id uuid not null references donations(id) on delete cascade,
  inventory_item_id uuid not null references inventory_items(id) on delete cascade,
  quantity integer not null
);
create index donation_line_items_donation_idx on donation_line_items(donation_id);

-- ----- invoices -----------------------------------------------------------

create table invoices (
  id uuid primary key default uuid_generate_v4(),
  organization_id uuid not null references organizations(id) on delete cascade,
  vendor_name text not null,
  invoice_date date not null,
  file_url text,
  total_amount numeric(12, 2),
  ocr_status ocr_status_t not null default 'pending',
  review_status review_status_t not null default 'pending',
  uploaded_by uuid references users(id) on delete set null,
  parsed_lines jsonb,
  created_at timestamptz not null default now()
);
create index invoices_org_idx on invoices(organization_id, invoice_date desc);

-- ----- discrepancies ------------------------------------------------------

create table discrepancies (
  id uuid primary key default uuid_generate_v4(),
  organization_id uuid not null references organizations(id) on delete cascade,
  inventory_item_id uuid not null references inventory_items(id) on delete cascade,
  type discrepancy_type_t not null,
  expected_value integer,
  observed_value integer,
  status discrepancy_status_t not null default 'open',
  notes text,
  created_at timestamptz not null default now()
);
create index discrepancies_org_idx on discrepancies(organization_id, status);

-- ----- update timestamp triggers -----------------------------------------

create or replace function set_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

create trigger trg_orgs_updated_at before update on organizations
  for each row execute function set_updated_at();
create trigger trg_zones_updated_at before update on zones
  for each row execute function set_updated_at();

-- ----- inventory mutation helpers ----------------------------------------

create or replace function apply_inventory_change(
  p_org uuid,
  p_item uuid,
  p_delta integer,
  p_source inventory_change_source_t,
  p_camera_event uuid default null,
  p_donor text default null,
  p_notes text default null,
  p_user uuid default null
) returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_change_id uuid;
  v_breakdown jsonb;
  v_key text;
  v_current integer;
begin
  if p_delta = 0 then
    raise exception 'quantity_delta must be non-zero';
  end if;

  v_key := p_source::text;

  update inventory_items
     set quantity_on_hand = quantity_on_hand + p_delta,
         source_breakdown = case
           when p_delta > 0 then
             jsonb_set(
               source_breakdown,
               array[v_key],
               to_jsonb(coalesce((source_breakdown->>v_key)::int, 0) + p_delta),
               true
             )
           else source_breakdown
         end,
         last_updated_at = now()
   where id = p_item and organization_id = p_org;

  if not found then
    raise exception 'inventory_items % not found in organization %', p_item, p_org;
  end if;

  insert into inventory_changes (
    organization_id, inventory_item_id, camera_event_id,
    source, quantity_delta, donor_name, notes, created_by
  ) values (
    p_org, p_item, p_camera_event, p_source, p_delta, p_donor, p_notes, p_user
  ) returning id into v_change_id;

  return v_change_id;
end;
$$;

-- ----- helper: get the caller's organization id --------------------------

create or replace function current_organization_id()
returns uuid language sql stable security definer set search_path = public as $$
  select organization_id from users where id = auth.uid()
$$;

-- ----- storage bucket for snapshots --------------------------------------

insert into storage.buckets (id, name, public)
values ('snapshots', 'snapshots', false)
on conflict (id) do nothing;
