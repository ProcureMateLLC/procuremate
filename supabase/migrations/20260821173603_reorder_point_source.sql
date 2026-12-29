-- PM-432: record WHO chose an item's target level, so recommended targets are
-- never silently presented as operator-set ("never pretend they set it").
-- null = the target predates this column; every write path was a human, so
-- readers treat null as operator-chosen.

alter table public.inventory_items
  add column if not exists reorder_point_source text
  constraint inventory_items_reorder_point_source_domain
  check (reorder_point_source in ('operator', 'recommended'));

comment on column public.inventory_items.reorder_point_source is
  'Provenance of reorder_point: operator (human-chosen; also the reading of null, which predates this column) or recommended (seeded by the par engine, PM-432). Cleared with the target.';

-- update_inventory_metadata learns the provenance. Adding a defaulted parameter
-- creates a NEW signature; the old one is dropped explicitly (same pattern as
-- 20260727182834) so PostgREST never faces an ambiguous overload.
create or replace function update_inventory_metadata(
  p_item            uuid,
  p_display_name    text default null,
  p_category        text default null,
  p_zone_id         uuid default null,
  p_reorder_point   integer default null,
  p_unit            text default null,
  p_primary_vendor  text default null,
  p_brand           text default null,
  p_room_id         uuid default null,
  p_clear           text[] default '{}',
  p_reorder_source  text default null
) returns void
language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := current_organization_id();
  v_bad text;
begin
  if role_has_capability(auth.uid(), 'inventory.adjust') is not true then
    raise exception 'forbidden: capability';
  end if;
  if p_room_id is not null and not exists (
    select 1 from rooms where id = p_room_id and organization_id = v_org
  ) then
    raise exception 'forbidden: room not found in org';
  end if;
  if p_reorder_source is not null
     and p_reorder_source not in ('operator', 'recommended') then
    raise exception 'invalid reorder source: %', p_reorder_source;
  end if;

  -- Reject unknown / non-clearable column names rather than silently ignoring
  -- them, so a typo in a caller surfaces instead of looking like a no-op save.
  select c into v_bad
    from unnest(coalesce(p_clear, '{}')) as c
   where c not in ('category', 'zone_id', 'reorder_point', 'unit', 'primary_vendor', 'brand')
   limit 1;
  if v_bad is not null then
    raise exception 'invalid clear field: %', v_bad;
  end if;

  update inventory_items
     set display_name   = coalesce(p_display_name, display_name),
         category       = case when 'category'       = any(p_clear) then null
                               else coalesce(p_category, category) end,
         zone_id        = case when 'zone_id'        = any(p_clear) then null
                               else coalesce(p_zone_id, zone_id) end,
         reorder_point  = case when 'reorder_point'  = any(p_clear) then null
                               else coalesce(p_reorder_point, reorder_point) end,
         -- Provenance travels with the target: a SET records who chose it (a
         -- human caller that says nothing is an operator); a CLEAR erases it.
         reorder_point_source = case
           when 'reorder_point' = any(p_clear) then null
           when p_reorder_point is not null then coalesce(p_reorder_source, 'operator')
           else reorder_point_source end,
         unit           = case when 'unit'           = any(p_clear) then null
                               else coalesce(p_unit, unit) end,
         primary_vendor = case when 'primary_vendor' = any(p_clear) then null
                               else coalesce(p_primary_vendor, primary_vendor) end,
         brand          = case when 'brand'          = any(p_clear) then null
                               else coalesce(p_brand, brand) end,
         room_id        = coalesce(p_room_id, room_id),
         last_updated_at = now()
   where id = p_item and organization_id = v_org and removed_at is null;
  if not found then
    raise exception 'forbidden: item not found in org or removed';
  end if;
end $$;

revoke all on function update_inventory_metadata(uuid, text, text, uuid, integer, text, text, text, uuid, text[], text)
  from public, anon;
grant execute on function update_inventory_metadata(uuid, text, text, uuid, integer, text, text, text, uuid, text[], text)
  to authenticated;

drop function if exists update_inventory_metadata(uuid, text, text, uuid, integer, text, text, text, uuid, text[]);
