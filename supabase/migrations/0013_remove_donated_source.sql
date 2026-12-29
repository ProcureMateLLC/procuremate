-- =============================================================================
-- Drop 'donated' from inventory_change_source_t.
--
-- Final piece of the donations removal: the source enum itself loses the
-- 'donated' value, and apply_inventory_change is recreated against the new
-- enum. Historical 'donated' rows in inventory_changes (none in production)
-- would be translated to 'manual' before the type swap.
-- =============================================================================

drop function if exists apply_inventory_change(
  uuid, uuid, integer, inventory_change_source_t, uuid, text, uuid
);

create type inventory_change_source_t__new as enum (
  'camera',
  'manual',
  'purchased',
  'grant_funded',
  'vendor_delivery',
  'internal_transfer',
  'customer_return',
  'sample',
  'return',
  'kitchen_use',
  'waste',
  'transfer',
  'unknown'
);

update inventory_changes set source = 'manual'::inventory_change_source_t where source = 'donated';

alter table inventory_changes
  alter column source type inventory_change_source_t__new
  using source::text::inventory_change_source_t__new;

drop type inventory_change_source_t;
alter type inventory_change_source_t__new rename to inventory_change_source_t;

create or replace function apply_inventory_change(
  p_org uuid,
  p_item uuid,
  p_delta integer,
  p_source inventory_change_source_t,
  p_camera_event uuid default null,
  p_notes text default null,
  p_user uuid default null
) returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_change_id uuid;
  v_key text;
begin
  if auth.uid() is not null and p_org <> current_organization_id() then
    raise exception 'forbidden: caller org does not match p_org';
  end if;

  if p_delta = 0 then
    raise exception 'quantity_delta must be non-zero';
  end if;

  v_key := p_source::text;

  update inventory_items
     set quantity_on_hand = quantity_on_hand + p_delta,
         source_breakdown = case
           when p_delta > 0 then
             jsonb_set(
               source_breakdown,
               array[v_key],
               to_jsonb(coalesce((source_breakdown->>v_key)::int, 0) + p_delta),
               true
             )
           else source_breakdown
         end,
         last_updated_at = now()
   where id = p_item and organization_id = p_org;

  if not found then
    raise exception 'inventory_items % not found in organization %', p_item, p_org;
  end if;

  insert into inventory_changes (
    organization_id, inventory_item_id, camera_event_id,
    source, quantity_delta, notes, created_by
  ) values (
    p_org, p_item, p_camera_event, p_source, p_delta, p_notes, p_user
  ) returning id into v_change_id;

  return v_change_id;
end;
$$;

revoke execute on function apply_inventory_change(
  uuid, uuid, integer, inventory_change_source_t, uuid, text, uuid
) from public, anon;
grant execute on function apply_inventory_change(
  uuid, uuid, integer, inventory_change_source_t, uuid, text, uuid
) to authenticated;

update inventory_items
   set source_breakdown = source_breakdown - 'donated'
 where source_breakdown ? 'donated';
