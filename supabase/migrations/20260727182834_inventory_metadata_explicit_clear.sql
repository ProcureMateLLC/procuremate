-- Let the item edit sheet actually CLEAR a field.
--
-- update_inventory_metadata coalesced every parameter:
--     set primary_vendor = coalesce(p_primary_vendor, primary_vendor)
-- so null meant "leave unchanged" and there was no way to express "blank this
-- out". Blanking Primary vendor / Brand / Reorder point, or picking
-- "— No zone —", sent null, changed nothing, and still reported Updated —
-- silent data loss of the user's intent. A par in particular could never be
-- un-set from the sheet.
--
-- Fix: keep null = "leave unchanged" (every existing caller depends on it) and
-- add an explicit p_clear list naming the columns to null out. Clearing is now
-- something the caller has to ask for by name, so no current behaviour shifts.
--
-- p_clear accepts: display_name is intentionally NOT clearable (an item must
-- keep a name); room_id is not clearable (an item always lives somewhere —
-- moving it is a transfer, not a clear).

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
  p_clear           text[] default '{}'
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

-- Same grant posture as the 9-arg version this supersedes (0084): authenticated
-- only, never public/anon. Postgres treats the added default parameter as a new
-- signature, so the old one is dropped explicitly to avoid an ambiguous
-- overload where PostgREST could pick either.
revoke all on function update_inventory_metadata(uuid, text, text, uuid, integer, text, text, text, uuid, text[])
  from public, anon;
grant execute on function update_inventory_metadata(uuid, text, text, uuid, integer, text, text, text, uuid, text[])
  to authenticated;

drop function if exists update_inventory_metadata(uuid, text, text, uuid, integer, text, text, text, uuid);
