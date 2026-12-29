-- =============================================================================
-- Location Architecture — item.location_id retrofit (Location Spec v1 §2.3/§2.4).
--
-- Every inventory item is scoped to exactly one Location (a named physical space,
-- introduced in 0071). This migration:
--   1. adds inventory_items.location_id (FK -> locations),
--   2. backfills legacy items into an "Unassigned" location per facility that has
--      items but had no home for them yet (§2.4), and
--   3. teaches the gated create/update RPCs to set location, defaulting to the
--      facility's Unassigned location so no write path can ever leave an item
--      location-less (the UI add/scan flows make location a required field; the
--      Unassigned fallback only protects legacy/bulk/import callers — §7, §9 Q4).
--
-- location_id stays nullable at the column level so a future location-delete flow
-- (out of scope this sprint, §5.4) can `on delete set null` without blocking;
-- the RPC layer guarantees a non-null location on every insert.
-- =============================================================================

alter table inventory_items
  add column if not exists location_id uuid references locations(id) on delete set null;
create index if not exists inventory_items_location_idx on inventory_items(location_id);

-- ---------------------------------------------------------------------------
-- §2.4 migration of existing items: any facility that still has items with no
-- location gets an "Unassigned" location, and those items are parked there.
-- ---------------------------------------------------------------------------
insert into locations (organization_id, name)
select distinct ii.organization_id, 'Unassigned'
  from inventory_items ii
 where ii.location_id is null
   and not exists (
     select 1 from locations l
      where l.organization_id = ii.organization_id
        and lower(l.name) = 'unassigned'
   );

update inventory_items ii
   set location_id = l.id
  from locations l
 where ii.location_id is null
   and l.organization_id = ii.organization_id
   and lower(l.name) = 'unassigned';

-- ---------------------------------------------------------------------------
-- ensure_unassigned_location — get-or-create the facility's catch-all location.
-- Used as the write-path fallback when a caller does not supply a location.
-- ---------------------------------------------------------------------------
create or replace function ensure_unassigned_location(p_org uuid)
returns uuid language plpgsql security definer set search_path = public as $$
declare v_id uuid;
begin
  select id into v_id
    from locations
   where organization_id = p_org and lower(name) = 'unassigned'
   limit 1;
  if v_id is null then
    insert into locations (organization_id, name)
      values (p_org, 'Unassigned')
      returning id into v_id;
  end if;
  return v_id;
end $$;

-- ---------------------------------------------------------------------------
-- create_inventory_item — now location-aware. Replaces the 0031 signature.
-- p_location_id is validated to belong to the caller's org; when omitted it
-- resolves to the org's Unassigned location so the item is never location-less.
-- ---------------------------------------------------------------------------
drop function if exists create_inventory_item(uuid, text, integer, inventory_change_source_t, uuid);

create or replace function create_inventory_item(
  p_canonical_item_id  uuid,
  p_display_name       text,
  p_initial_quantity   integer,
  p_source             inventory_change_source_t,
  p_zone_id            uuid default null,
  p_location_id        uuid default null
) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := current_organization_id();
  v_item uuid;
  v_location uuid;
begin
  -- Null-safe capability check (matches the 0035 capability-null-safety fix).
  if role_has_capability(auth.uid(), 'inventory.create') is not true then
    raise exception 'forbidden: capability';
  end if;
  if p_canonical_item_id is null then
    raise exception 'forbidden: ambiguous (canonical_item_id required)';
  end if;
  if p_source = 'camera' then
    raise exception 'forbidden: use accept_vision_detection for camera-sourced writes';
  end if;
  if p_initial_quantity < 0 then
    raise exception 'invalid: initial_quantity must be >= 0';
  end if;

  if p_location_id is not null then
    if not exists (
      select 1 from locations where id = p_location_id and organization_id = v_org
    ) then
      raise exception 'forbidden: location not found in org';
    end if;
    v_location := p_location_id;
  else
    v_location := ensure_unassigned_location(v_org);
  end if;

  insert into inventory_items
    (organization_id, canonical_item_id, display_name, zone_id, location_id,
     quantity_on_hand, source_breakdown)
    values (v_org, p_canonical_item_id, p_display_name, p_zone_id, v_location, 0, '{}'::jsonb)
    returning id into v_item;

  if p_initial_quantity > 0 then
    perform apply_inventory_change_v2(
      v_item, p_initial_quantity, p_source,
      jsonb_build_object('kind','user_stated','ref_id', null)
    );
  end if;
  return v_item;
end $$;

revoke all on function create_inventory_item(uuid,text,integer,inventory_change_source_t,uuid,uuid)
  from public, anon;
grant execute on function create_inventory_item(uuid,text,integer,inventory_change_source_t,uuid,uuid)
  to authenticated;

-- ---------------------------------------------------------------------------
-- update_inventory_metadata — gains p_location_id (validated against the org).
-- Replaces the 0059 signature; all prior params keep their coalesce semantics.
-- ---------------------------------------------------------------------------
drop function if exists update_inventory_metadata(uuid, text, text, uuid, integer, text, text);

create or replace function update_inventory_metadata(
  p_item            uuid,
  p_display_name    text default null,
  p_category        text default null,
  p_zone_id         uuid default null,
  p_reorder_point   integer default null,
  p_unit            text default null,
  p_primary_vendor  text default null,
  p_location_id     uuid default null
) returns void
language plpgsql security definer set search_path = public as $$
declare v_org uuid := current_organization_id();
begin
  if role_has_capability(auth.uid(), 'inventory.adjust') is not true then
    raise exception 'forbidden: capability';
  end if;
  if p_location_id is not null and not exists (
    select 1 from locations where id = p_location_id and organization_id = v_org
  ) then
    raise exception 'forbidden: location not found in org';
  end if;
  update inventory_items
     set display_name    = coalesce(p_display_name, display_name),
         category        = coalesce(p_category, category),
         zone_id         = coalesce(p_zone_id, zone_id),
         reorder_point   = coalesce(p_reorder_point, reorder_point),
         unit            = coalesce(p_unit, unit),
         primary_vendor  = coalesce(p_primary_vendor, primary_vendor),
         location_id     = coalesce(p_location_id, location_id),
         last_updated_at = now()
   where id = p_item and organization_id = v_org and removed_at is null;
  if not found then
    raise exception 'forbidden: item not found in org or removed';
  end if;
end $$;

revoke all on function update_inventory_metadata(uuid, text, text, uuid, integer, text, text, uuid)
  from public, anon;
grant execute on function update_inventory_metadata(uuid, text, text, uuid, integer, text, text, uuid)
  to authenticated;
