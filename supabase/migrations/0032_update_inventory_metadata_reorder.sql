-- 0032_update_inventory_metadata_reorder.sql
--
-- Extend update_inventory_metadata to accept p_reorder_point. The bulk PATCH
-- route's set_reorder_point action funnels through this RPC after Task 17
-- migrated the last direct-write callsites for the inventory_items gated
-- table. Behavior is otherwise identical to the 0031 definition (capability
-- check, removed_at filter, raise on not-found).

-- Drop the previous 4-arg signature so the new 5-arg replacement is the only
-- definition. The old grant disappears with the function.
drop function if exists update_inventory_metadata(uuid, text, text, uuid);

create or replace function update_inventory_metadata(
  p_item          uuid,
  p_display_name  text default null,
  p_category      text default null,
  p_zone_id       uuid default null,
  p_reorder_point integer default null
) returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid := current_organization_id();
begin
  if not role_has_capability(auth.uid(), 'inventory.adjust') then
    raise exception 'forbidden: capability';
  end if;
  update inventory_items
     set display_name    = coalesce(p_display_name, display_name),
         category        = coalesce(p_category, category),
         zone_id         = coalesce(p_zone_id, zone_id),
         reorder_point   = coalesce(p_reorder_point, reorder_point),
         last_updated_at = now()
   where id = p_item and organization_id = v_org and removed_at is null;
  if not found then
    raise exception 'forbidden: item not found in org or removed';
  end if;
end $$;

grant execute on function update_inventory_metadata(uuid, text, text, uuid, integer) to authenticated;
