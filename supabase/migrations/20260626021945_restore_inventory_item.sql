-- restore_inventory_item — the inverse of soft_remove_inventory_item, enabling the
-- mobile "undo" on a soft-removed item. Same SECURITY DEFINER tenant-guard +
-- capability ('inventory.soft_remove') as the remove path. Additive + idempotent.
-- Applied to prod via MCP at version 20260626021945; this file reconciles repo<->prod.
create or replace function public.restore_inventory_item(p_item uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid := current_organization_id();
begin
  if not role_has_capability(auth.uid(), 'inventory.soft_remove') then
    raise exception 'forbidden: capability';
  end if;
  update inventory_items
     set removed_at = null, removed_by = null, removed_reason = null
   where id = p_item and organization_id = v_org and removed_at is not null;
  if not found then
    raise exception 'forbidden: item not found in org or not removed';
  end if;
end $$;

revoke all on function public.restore_inventory_item(uuid) from public, anon;
grant execute on function public.restore_inventory_item(uuid) to authenticated;
