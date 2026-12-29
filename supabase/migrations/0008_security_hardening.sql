-- =============================================================================
-- Security + performance hardening surfaced by Supabase advisors.
--
-- 1. SECURITY DEFINER RPC functions previously trusted caller-supplied p_org.
--    A signed-in user could call /rest/v1/rpc/restock_projection_for_org with
--    any org's UUID and read it (the function bypasses RLS). Each callable
--    function now verifies the caller's org matches p_org. Service-role calls
--    (auth.uid() is null) skip the check.
-- 2. RLS policies on organizations + users re-evaluated auth.uid() per row;
--    wrap in (select ...) so PG evaluates once per query.
-- 3. set_updated_at trigger function gets an explicit search_path.
-- 4. Add covering indexes on foreign keys participating in common joins.
-- =============================================================================

-- ----- 1. RPC tenant-isolation guard -------------------------------------

create or replace function apply_inventory_change(
  p_org uuid,
  p_item uuid,
  p_delta integer,
  p_source inventory_change_source_t,
  p_camera_event uuid default null,
  p_donor text default null,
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
    source, quantity_delta, donor_name, notes, created_by
  ) values (
    p_org, p_item, p_camera_event, p_source, p_delta, p_donor, p_notes, p_user
  ) returning id into v_change_id;

  return v_change_id;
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
  if auth.uid() is not null and p_org <> current_organization_id() then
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
grant execute on function restock_projection_for_org(uuid, integer) to authenticated;

create or replace function audit_log_write(
  p_org uuid,
  p_actor uuid,
  p_actor_email text,
  p_action audit_action_t,
  p_target_type text default null,
  p_target_id text default null,
  p_metadata jsonb default null
) returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_id uuid;
begin
  if auth.uid() is not null then
    if p_org <> current_organization_id() then
      raise exception 'forbidden: caller org does not match p_org';
    end if;
    -- Authenticated callers may not impersonate another actor.
    if p_actor is not null and p_actor <> auth.uid() then
      raise exception 'forbidden: cannot log on behalf of another user';
    end if;
  end if;

  if p_actor is not null and not exists (
    select 1 from users u where u.id = p_actor and u.organization_id = p_org
  ) then
    raise exception 'actor % is not a member of org %', p_actor, p_org;
  end if;

  insert into audit_log (
    organization_id, actor_user_id, actor_email, action,
    target_type, target_id, metadata
  ) values (
    p_org, p_actor, p_actor_email, p_action,
    p_target_type, p_target_id, p_metadata
  ) returning id into v_id;
  return v_id;
end;
$$;
grant execute on function audit_log_write(uuid, uuid, text, audit_action_t, text, text, jsonb) to authenticated;

create or replace function check_ai_quota(p_org uuid, p_model text)
returns boolean language plpgsql security definer set search_path = public as $$
declare
  v_cap integer;
  v_used integer;
begin
  -- Worker uses service role (auth.uid() is null); user calls must match org.
  if auth.uid() is not null and p_org <> current_organization_id() then
    raise exception 'forbidden: caller org does not match p_org';
  end if;

  select ai_calls_monthly_cap into v_cap from organizations where id = p_org;
  if v_cap is null then
    raise exception 'organization % not found', p_org;
  end if;

  select count(*) into v_used
    from ai_call_log
   where organization_id = p_org
     and occurred_at >= date_trunc('month', now());

  if v_used >= v_cap then
    return false;
  end if;

  insert into ai_call_log (organization_id, model) values (p_org, p_model);
  return true;
end;
$$;

-- ----- 2. RLS initplan fix -----------------------------------------------

drop policy if exists "owners can update org" on organizations;
create policy "owners can update org"
  on organizations for update to authenticated
  using (
    id = current_organization_id()
    and exists (select 1 from users where id = (select auth.uid()) and role = 'owner')
  );

drop policy if exists "owners manage users" on users;
create policy "owners manage users"
  on users for all to authenticated
  using (
    organization_id = current_organization_id()
    and exists (select 1 from users where id = (select auth.uid()) and role in ('owner', 'manager'))
  )
  with check (organization_id = current_organization_id());

-- ----- 3. Set explicit search_path on trigger function -------------------

create or replace function set_updated_at()
returns trigger language plpgsql set search_path = public as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

-- ----- 4. Cover foreign keys with indexes --------------------------------

create index if not exists camera_events_camera_idx
  on camera_events (camera_id);
create index if not exists camera_events_zone_idx
  on camera_events (detected_zone_id);
create index if not exists camera_events_reviewer_idx
  on camera_events (reviewed_by);
create index if not exists inventory_items_canonical_idx
  on inventory_items (canonical_item_id);
create index if not exists inventory_changes_event_idx
  on inventory_changes (camera_event_id);
create index if not exists inventory_changes_creator_idx
  on inventory_changes (created_by);
create index if not exists donation_line_items_item_idx
  on donation_line_items (inventory_item_id);
create index if not exists donations_receiver_idx
  on donations (received_by);
create index if not exists invoices_uploader_idx
  on invoices (uploaded_by);
create index if not exists discrepancies_item_idx
  on discrepancies (inventory_item_id);
create index if not exists audit_log_actor_idx
  on audit_log (actor_user_id);
