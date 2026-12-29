-- =============================================================================
-- 0025_item_identifiers — indexed identifier mapping replacing the
-- canonical_items.identifiers jsonb blob. Vendor-SKU-safe via vendor_id column.
-- =============================================================================

create type identifier_type_t as enum (
  'ndc', 'upc', 'gtin', 'ean', 'mpn', 'vendor_sku', 'custom'
);

create or replace function nil_uuid() returns uuid
  language sql immutable as $$ select '00000000-0000-0000-0000-000000000000'::uuid $$;

-- Audit table for carry-forward keys we couldn't classify.
-- Drained manually before 0032 ships.
create table migration_0025_skipped (
  canonical_item_id uuid not null references canonical_items(id) on delete cascade,
  key               text not null,
  value             text not null,
  created_at        timestamptz not null default now()
);

create table item_identifiers (
  id                  uuid primary key default uuid_generate_v4(),
  canonical_item_id   uuid not null references canonical_items(id) on delete cascade,
  identifier_type     identifier_type_t not null,
  identifier_value    text not null,
  organization_id     uuid null references organizations(id) on delete cascade,
  vendor_id           uuid null references vendors(id) on delete set null,
  source              text not null,
  verified_at         timestamptz null,
  created_at          timestamptz not null default now(),

  constraint vendor_sku_requires_vendor
    check ((identifier_type = 'vendor_sku' and vendor_id is not null)
           or (identifier_type <> 'vendor_sku')),
  constraint global_id_forbids_vendor
    check ((identifier_type in ('ndc','upc','gtin','ean','mpn') and vendor_id is null)
           or (identifier_type not in ('ndc','upc','gtin','ean','mpn')))
);

create unique index item_identifiers_uniq_idx
  on item_identifiers (identifier_type, identifier_value,
                       coalesce(organization_id, nil_uuid()),
                       coalesce(vendor_id, nil_uuid()));

create index item_identifiers_canonical_idx on item_identifiers(canonical_item_id);
create index item_identifiers_lookup_idx
  on item_identifiers(identifier_type, identifier_value, organization_id, vendor_id);

alter table item_identifiers enable row level security;

create policy item_identifiers_select on item_identifiers
  for select to authenticated
  using (organization_id is null or organization_id = current_organization_id());

create policy item_identifiers_no_direct_writes on item_identifiers
  for all to authenticated using (false) with check (false);

-- Carry-forward from canonical_items.identifiers jsonb.
-- Anything that fails to cast to identifier_type_t is logged for triage.
do $$
declare
  r record;
  k_type identifier_type_t;
begin
  for r in
    select c.id as canonical_item_id, kv.key, kv.value
      from canonical_items c
           cross join lateral jsonb_each_text(coalesce(c.identifiers, '{}'::jsonb)) kv
  loop
    begin
      k_type := r.key::identifier_type_t;
      insert into item_identifiers
        (canonical_item_id, identifier_type, identifier_value, source)
        values (r.canonical_item_id, k_type, r.value, 'carryforward_0025')
        on conflict (identifier_type, identifier_value,
                     coalesce(organization_id, nil_uuid()),
                     coalesce(vendor_id, nil_uuid()))
          do nothing;
    exception when others then
      insert into migration_0025_skipped (canonical_item_id, key, value)
        values (r.canonical_item_id, r.key, r.value);
    end;
  end loop;
end $$;

-- NB: canonical_items.identifiers is intentionally NOT dropped here.
-- 0032_drop_legacy_identifiers ships in a follow-up PR after production validates writes.
