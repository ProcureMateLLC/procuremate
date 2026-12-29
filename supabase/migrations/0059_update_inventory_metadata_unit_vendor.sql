-- =============================================================================
-- 0059_update_inventory_metadata_unit_vendor
--
-- The Add Item form has captured unit, primary_vendor, and reorder_point
-- since 0024, but update_inventory_metadata only persisted reorder_point.
-- Route handlers couldn't write the missing columns without bypassing the
-- gated RPC (and the no-restricted-syntax lint catches direct UPDATEs).
-- Extends the RPC with the two missing params; existing callers pass null
-- via coalesce semantics and behavior is unchanged for them.
-- =============================================================================

create or replace function update_inventory_metadata(
  p_item            uuid,
  p_display_name    text default null,
  p_category        text default null,
  p_zone_id         uuid default null,
  p_reorder_point   integer default null,
  p_unit            text default null,
  p_primary_vendor  text default null
) returns void
language plpgsql security definer set search_path = public as $$
declare v_org uuid := current_organization_id();
begin
  if role_has_capability(auth.uid(), 'inventory.adjust') is not true then
    raise exception 'forbidden: capability';
  end if;
  update inventory_items
     set display_name    = coalesce(p_display_name, display_name),
         category        = coalesce(p_category, category),
         zone_id         = coalesce(p_zone_id, zone_id),
         reorder_point   = coalesce(p_reorder_point, reorder_point),
         unit            = coalesce(p_unit, unit),
         primary_vendor  = coalesce(p_primary_vendor, primary_vendor),
         last_updated_at = now()
   where id = p_item and organization_id = v_org and removed_at is null;
  if not found then
    raise exception 'forbidden: item not found in org or removed';
  end if;
end $$;

revoke all on function update_inventory_metadata(uuid, text, text, uuid, integer, text, text) from public, anon;
grant execute on function update_inventory_metadata(uuid, text, text, uuid, integer, text, text) to authenticated;
