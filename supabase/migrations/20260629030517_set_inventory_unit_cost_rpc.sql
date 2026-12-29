-- PM-257: gated writer for the manual unit price. inventory_items is a gated table
-- (writes must go through a SECURITY DEFINER RPC, never a direct client UPDATE), so
-- setting the manually-entered price needs its own small RPC. Org is forced from the
-- session — the caller can only price items in their own organization.
create or replace function set_inventory_unit_cost(p_item uuid, p_unit_cost numeric)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org uuid := current_organization_id();
begin
  update inventory_items
     set unit_cost = p_unit_cost
   where id = p_item
     and organization_id = v_org;
  if not found then
    raise exception 'forbidden: item not in org';
  end if;
end;
$$;

revoke all on function set_inventory_unit_cost(uuid, numeric) from public, anon;
grant execute on function set_inventory_unit_cost(uuid, numeric) to authenticated;
