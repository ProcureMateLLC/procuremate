-- =============================================================================
-- 0028_recommendations_schema — the app↔engine contract.
-- Tables: recommendations, reorder_threshold_proposals.
-- Triggers: trg_soft_remove_cancels_recs (depends on 0026's removed_at column).
-- Pricing staleness is computed on READ via price_is_stale() — no cached column.
-- =============================================================================

create type recommendation_status_t as enum (
  'active', 'accepted', 'dismissed', 'snoozed', 'expired',
  'cancelled_item_removed', 'cancelled_no_pricing'
);

create type urgency_level_t as enum ('low', 'medium', 'high', 'critical');

create type recommendation_kind_t as enum ('exact_match', 'equivalent', 'pack_size');

create type reorder_threshold_status_t as enum ('pending', 'accepted', 'rejected', 'superseded');

create table recommendations (
  id                       uuid primary key default uuid_generate_v4(),
  organization_id          uuid not null references organizations(id) on delete cascade,
  inventory_item_id        uuid not null references inventory_items(id) on delete cascade,
  canonical_item_id        uuid null references canonical_items(id),

  current_vendor_id        uuid null references vendors(id),
  suggested_vendor_id      uuid not null references vendors(id),

  current_unit_price       numeric(12, 2) null,
  suggested_unit_price     numeric(12, 2) not null,
  suggested_shipping       numeric(12, 2) not null default 0,
  suggested_taxes_fees     numeric(12, 2) not null default 0,
  suggested_landed_cost    numeric(12, 2) not null,

  est_annual_savings       numeric(12, 2) null,

  urgency_level            urgency_level_t not null default 'low',
  days_until_stockout      integer null,

  kind                     recommendation_kind_t not null,
  why                      text not null,
  shipping_impact          jsonb null,
  consolidation_impact     jsonb null,

  price_source_id          uuid null references vendor_prices(id),
  last_verified_at         timestamptz not null default now(),

  status                   recommendation_status_t not null default 'active',
  snoozed_until            timestamptz null,
  accepted_at              timestamptz null,
  dismissed_at             timestamptz null,
  cancelled_at             timestamptz null,
  cancelled_reason         text null,

  recreated_from_id        uuid null references recommendations(id),

  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now()
);

create index recommendations_active_idx
  on recommendations(organization_id, urgency_level desc, suggested_landed_cost asc)
  where status = 'active';

create index recommendations_snoozed_idx
  on recommendations(organization_id, snoozed_until)
  where status = 'snoozed';

create index recommendations_by_item_idx
  on recommendations(inventory_item_id, status);

alter table recommendations enable row level security;
create policy recommendations_select on recommendations
  for select to authenticated
  using (organization_id = current_organization_id());
create policy recommendations_no_direct_writes on recommendations
  for all to authenticated using (false) with check (false);

create table reorder_threshold_proposals (
  id                 uuid primary key default uuid_generate_v4(),
  organization_id    uuid not null references organizations(id) on delete cascade,
  inventory_item_id  uuid not null references inventory_items(id) on delete cascade,
  suggested_value    integer not null check (suggested_value > 0),
  final_value        integer null,
  basis              jsonb not null,
  status             reorder_threshold_status_t not null default 'pending',
  proposed_at        timestamptz not null default now(),
  decided_at         timestamptz null,
  decided_by         uuid null references users(id) on delete set null
);

create index reorder_proposals_pending_idx
  on reorder_threshold_proposals(organization_id, proposed_at desc)
  where status = 'pending';

alter table reorder_threshold_proposals enable row level security;
create policy reorder_proposals_select on reorder_threshold_proposals
  for select to authenticated using (organization_id = current_organization_id());
create policy reorder_proposals_no_direct_writes on reorder_threshold_proposals
  for all to authenticated using (false) with check (false);

-- Cascade trigger: soft-remove an item, cancel its active recommendations.
create or replace function tr_soft_remove_cancels_recs()
returns trigger language plpgsql as $$
begin
  if OLD.removed_at is null and NEW.removed_at is not null then
    update recommendations
       set status = 'cancelled_item_removed',
           cancelled_at = now(),
           cancelled_reason = 'item_soft_removed',
           updated_at = now()
     where inventory_item_id = NEW.id
       and status in ('active', 'snoozed');
  end if;
  return NEW;
end $$;

create trigger trg_soft_remove_cancels_recs
  after update of removed_at on inventory_items
  for each row execute function tr_soft_remove_cancels_recs();
