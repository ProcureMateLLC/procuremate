-- =============================================================================
-- Restock projections.
--
-- Computes a "days remaining" estimate per inventory item using its average
-- daily outflow over the last `p_lookback_days` days. Items with no outflow
-- history return null for both projected fields. Used by /restock and the
-- dashboard restock widget.
-- =============================================================================

create or replace function restock_projection_for_org(
  p_org uuid,
  p_lookback_days integer default 30
) returns table (
  inventory_item_id uuid,
  display_name text,
  category text,
  quantity_on_hand integer,
  reorder_point integer,
  outflow_total integer,
  daily_outflow_avg numeric,
  days_remaining numeric
) language sql stable security definer set search_path = public as $$
  with outflows as (
    select
      ic.inventory_item_id,
      sum(abs(ic.quantity_delta)) as outflow_total
    from inventory_changes ic
    where ic.organization_id = p_org
      and ic.quantity_delta < 0
      and ic.created_at >= now() - (p_lookback_days || ' days')::interval
    group by ic.inventory_item_id
  )
  select
    i.id as inventory_item_id,
    i.display_name,
    i.category,
    i.quantity_on_hand,
    i.reorder_point,
    coalesce(o.outflow_total, 0)::integer as outflow_total,
    case
      when o.outflow_total is null or p_lookback_days <= 0 then null
      else round(o.outflow_total::numeric / p_lookback_days, 2)
    end as daily_outflow_avg,
    case
      when o.outflow_total is null or o.outflow_total = 0 then null
      else round(i.quantity_on_hand::numeric * p_lookback_days / o.outflow_total, 1)
    end as days_remaining
  from inventory_items i
  left join outflows o on o.inventory_item_id = i.id
  where i.organization_id = p_org
  order by
    -- Urgent items first: low days_remaining sorts before nulls.
    case when (
      case when o.outflow_total is null or o.outflow_total = 0 then null
      else round(i.quantity_on_hand::numeric * p_lookback_days / o.outflow_total, 1) end
    ) is null then 1 else 0 end,
    days_remaining asc nulls last;
$$;

grant execute on function restock_projection_for_org(uuid, integer) to authenticated;
