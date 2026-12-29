-- Close the stock writer to signed-in callers, and make four tenant guards
-- refuse a caller who has no organization.
--
-- 1. apply_inventory_change (latest body 0013) is the low-level stock writer
--    every camera, review, undo and room-QR path funnels through. It is
--    SECURITY DEFINER, and 0013 granted EXECUTE to `authenticated`; nothing
--    later revoked it (0088 only added service_role). So any signed-in account
--    could call it straight through PostgREST and change a count with no review,
--    no capability check, no camera proof, a source of its choosing (`camera`,
--    `correction`), notes that History shows as "camera verified", and any
--    p_user as the author. Nothing in apps/ calls it; every caller is itself a
--    SECURITY DEFINER function (checked in production's pg_proc), so revoking
--    the grant breaks no product path. apply_inventory_change_v2 remains the
--    user-facing adjust RPC, with its capability check and camera proof rule.
--
-- 2. The tenant guard in apply_inventory_change, restock_projection_for_org,
--    price_history_for_item and vendor_offers_for_item compared
--    `p_org <> current_organization_id()` (or let a NULL org through on
--    purpose). current_organization_id() is NULL for a soft-removed member, a
--    member of a deleted org, and a freshly signed-up account with no users
--    row (0045). `p_org <> NULL` is NULL, so the IF never fired and the definer
--    body ran for any org id the caller named: a removed member could read a
--    former employer's price history, supplier offers and restock projection,
--    and (through any definer caller) write its stock. This is the same hole
--    20260801231032 closed for the AI-credit RPCs. `is distinct from` makes the
--    guard refuse it.
--
--    The guard keeps its `auth.uid() is not null` half: anon holds no EXECUTE
--    on any of these functions, so a NULL uid means the service role or a
--    direct trusted connection, exactly as before. Only the comparison changes;
--    each body is otherwise byte-identical to the one production runs (the md5
--    of every prosrc was checked against the repo before this was written), and
--    every grant except the writer's `authenticated` grant is unchanged.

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
  if auth.uid() is not null and p_org is distinct from current_organization_id() then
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

create or replace function public.price_history_for_item(
  p_org    uuid,
  p_item   uuid,
  p_since  timestamptz
)
returns table (
  unit_landed_cost numeric,
  pack_size        integer,
  source           text,
  observed_at      timestamptz,
  is_current       boolean
)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  -- Service role carries no user id; every signed-in caller is pinned to its
  -- own org, and a caller with no org (removed, deleted org, no users row) is
  -- refused rather than waved through.
  if auth.uid() is not null and p_org is distinct from current_organization_id() then
    raise exception 'forbidden';
  end if;

  return query
    select (p.unit_price + p.shipping / greatest(p.pack_size, 1))::numeric,
           p.pack_size,
           p.source,
           p.quoted_at,
           p.is_current
      from public.vendor_prices p
     where p.organization_id   = p_org
       and p.inventory_item_id = p_item
       and p.quoted_at        >= p_since
     order by p.quoted_at desc;
end;
$$;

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
) language plpgsql stable security definer set search_path = public as $$
begin
  if auth.uid() is not null and p_org is distinct from current_organization_id() then
    raise exception 'forbidden: caller org does not match p_org';
  end if;

  return query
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
    case when (
      case when o.outflow_total is null or o.outflow_total = 0 then null
      else round(i.quantity_on_hand::numeric * p_lookback_days / o.outflow_total, 1) end
    ) is null then 1 else 0 end,
    days_remaining asc nulls last;
end;
$$;

create or replace function public.vendor_offers_for_item(
  p_org uuid,
  p_item uuid
)
returns table (
  vendor_id uuid,
  vendor_name text,
  unit_price numeric,
  shipping numeric,
  pack_size integer,
  trust_score smallint,
  lead_days smallint,
  is_default boolean,
  quoted_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is not null and p_org is distinct from current_organization_id() then
    raise exception 'forbidden';
  end if;

  return query
    select v.id,
           v.name,
           p.unit_price,
           p.shipping,
           p.pack_size,
           v.trust_score,
           v.default_lead_days,
           v.is_default,
           p.quoted_at
      from public.vendor_prices p
      join public.vendors v on v.id = p.vendor_id
     where p.organization_id = p_org
       and p.inventory_item_id = p_item
       and p.is_current
     order by (p.unit_price + p.shipping) asc, p.quoted_at desc;
end;
$$;

revoke execute on function public.apply_inventory_change(
  uuid, uuid, integer, inventory_change_source_t, uuid, text, uuid
) from public, anon, authenticated;
grant execute on function public.apply_inventory_change(
  uuid, uuid, integer, inventory_change_source_t, uuid, text, uuid
) to service_role;

notify pgrst, 'reload schema';
