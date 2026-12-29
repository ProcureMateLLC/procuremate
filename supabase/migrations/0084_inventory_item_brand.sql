-- Inventory item brand.
--
-- The Buy tab's price research keys off product identity: the query generator is
-- explicitly told to "include the exact brand and product name" (see
-- apps/web/lib/buy-agent/research.ts). Until now brand was only ever implicit in
-- display_name, so a freeform name like "water" produced a weak search query.
-- Capture brand as a first-class column on inventory_items and thread it through
-- the add/edit flows + research so the Buy tab can find the exact product.

alter table inventory_items add column if not exists brand text;

-- Extend update_inventory_metadata with p_brand. Drop the prior 8-arg signature
-- first (added in 0077) so we don't leave two overloads behind.
drop function if exists update_inventory_metadata(uuid, text, text, uuid, integer, text, text, uuid);

create or replace function update_inventory_metadata(
  p_item            uuid,
  p_display_name    text default null,
  p_category        text default null,
  p_zone_id         uuid default null,
  p_reorder_point   integer default null,
  p_unit            text default null,
  p_primary_vendor  text default null,
  p_brand           text default null,
  p_room_id         uuid default null
) returns void
language plpgsql security definer set search_path = public as $$
declare v_org uuid := current_organization_id();
begin
  if role_has_capability(auth.uid(), 'inventory.adjust') is not true then
    raise exception 'forbidden: capability';
  end if;
  if p_room_id is not null and not exists (
    select 1 from rooms where id = p_room_id and organization_id = v_org
  ) then
    raise exception 'forbidden: room not found in org';
  end if;
  update inventory_items
     set display_name    = coalesce(p_display_name, display_name),
         category        = coalesce(p_category, category),
         zone_id         = coalesce(p_zone_id, zone_id),
         reorder_point   = coalesce(p_reorder_point, reorder_point),
         unit            = coalesce(p_unit, unit),
         primary_vendor  = coalesce(p_primary_vendor, primary_vendor),
         brand           = coalesce(p_brand, brand),
         room_id         = coalesce(p_room_id, room_id),
         last_updated_at = now()
   where id = p_item and organization_id = v_org and removed_at is null;
  if not found then
    raise exception 'forbidden: item not found in org or removed';
  end if;
end $$;

revoke all on function update_inventory_metadata(uuid, text, text, uuid, integer, text, text, text, uuid)
  from public, anon;
grant execute on function update_inventory_metadata(uuid, text, text, uuid, integer, text, text, text, uuid)
  to authenticated;
