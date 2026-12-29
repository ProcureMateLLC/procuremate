-- 20260713120100_merge_inventory_skus.sql
-- PM-253: user-facing merge of two already-split duplicate canonical SKUs.
--
-- (Renamed from version 20260713120000 → 20260713120100 to resolve a hard
-- duplicate-version collision with org_included_locations, which owns
-- 20260713120000 in the prod ledger. No interdependency between the two; this
-- sorts immediately after it. Applied to prod out-of-band and recorded in the
-- ledger under this new version during the DB-readiness reconciliation.)
--
-- PM-173's unique index makes same-canonical duplicates impossible; what can
-- still exist is the same real product under two canonical_items rows (e.g.
-- "Sunny D" vs "SunnyD", canonicalized separately before PR #266). This adds:
--   * canonical_redirects — an org-scoped from→to canonical mapping, so a merge
--     sticks for the org without touching the SHARED canonical catalog;
--   * merge_inventory_skus(loser, survivor) — per loser stock row, either the
--     PM-173 combine recipe (same room as a survivor row) or a canonical
--     repoint, plus canonical-level child repoints and redirect bookkeeping;
--   * a create_inventory_item redefinition that follows redirects, so intake
--     can never resurrect a merged-away SKU.

create table canonical_redirects (
  organization_id        uuid not null references organizations(id) on delete cascade,
  from_canonical_item_id uuid not null references canonical_items(id) on delete cascade,
  to_canonical_item_id   uuid not null references canonical_items(id) on delete cascade,
  created_by             uuid null references auth.users(id) on delete set null,
  created_at             timestamptz not null default now(),
  primary key (organization_id, from_canonical_item_id),
  constraint canonical_redirects_no_self_loop
    check (from_canonical_item_id <> to_canonical_item_id)
);

create index canonical_redirects_to_idx
  on canonical_redirects (organization_id, to_canonical_item_id);

alter table canonical_redirects enable row level security;

create policy canonical_redirects_select on canonical_redirects
  for select to authenticated
  using (organization_id = current_organization_id());

-- All writes go through merge_inventory_skus (security definer).
create policy canonical_redirects_no_direct_writes on canonical_redirects
  for all to authenticated using (false) with check (false);

-- ---------------------------------------------------------------------------
-- Capability: merging SKUs is owner/manager only (staff read-only), like the
-- `recommendation.lifecycle` seed (20260630170000). Deviation from the plan's
-- literal SQL, which gated on the existing `inventory.soft_remove` capability
-- — but the 0029 MVP seed grants `inventory.soft_remove` to every role
-- (comment: "all three roles have all capabilities; Q1 lands as a data-only
-- UPDATE"), so gating on it would not actually reject staff. A dedicated
-- capability, granted only to owner/manager, is required for the gate to work.
-- ---------------------------------------------------------------------------
insert into role_capabilities (role, capability) values
  ('owner',   'inventory.merge_skus'),
  ('manager', 'inventory.merge_skus')
on conflict (role, capability) do nothing;

create or replace function merge_inventory_skus(
  p_loser_canonical_id    uuid,
  p_survivor_canonical_id uuid
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_org            uuid := current_organization_id();
  v_loser          record;
  v_surv_row       uuid;
  v_surv_name      text;
  v_rows_combined  int := 0;
  v_rows_repointed int := 0;
begin
  if role_has_capability(auth.uid(), 'inventory.merge_skus') is not true then
    raise exception 'forbidden: capability';
  end if;
  if p_loser_canonical_id is null or p_survivor_canonical_id is null
     or p_loser_canonical_id = p_survivor_canonical_id then
    raise exception 'invalid: two distinct canonical ids required';
  end if;

  -- This RPC is check-then-act (existence checks below, combine further
  -- down). Serialize concurrent merges of the same loser within an org
  -- BEFORE the existence checks run, not just before the combine — otherwise
  -- a second, overlapping merge of the same loser can pass both existence
  -- checks while the first merge is still mid-flight, then have its
  -- unconditional redirect upsert silently repoint the redirect to a
  -- different survivor once the first merge commits. Advisory
  -- (transaction-scoped), released automatically at commit or rollback — no
  -- explicit unlock needed.
  perform pg_advisory_xact_lock(hashtext(v_org::text), hashtext(p_loser_canonical_id::text));

  if not exists (select 1 from inventory_items
                  where organization_id = v_org
                    and canonical_item_id = p_survivor_canonical_id
                    and removed_at is null) then
    raise exception 'invalid: survivor not found';
  end if;
  if not exists (select 1 from inventory_items
                  where organization_id = v_org
                    and canonical_item_id = p_loser_canonical_id
                    and removed_at is null) then
    raise exception 'invalid: nothing to merge';
  end if;

  -- Repointed rows adopt the survivor's representative name (oldest active row)
  -- so one product shows one name everywhere.
  select display_name into v_surv_name
    from inventory_items
   where organization_id = v_org
     and canonical_item_id = p_survivor_canonical_id
     and removed_at is null
   order by created_at asc, id asc
   limit 1;

  for v_loser in
    select id, room_id, quantity_on_hand
      from inventory_items
     where organization_id = v_org
       and canonical_item_id = p_loser_canonical_id
       and removed_at is null
     order by id
     for update
  loop
    select id into v_surv_row
      from inventory_items
     where organization_id = v_org
       and canonical_item_id = p_survivor_canonical_id
       and room_id is not distinct from v_loser.room_id
       and removed_at is null
     for update;

    if v_surv_row is null then
      -- No survivor row in this room: the loser row just switches product.
      update inventory_items
         set canonical_item_id = p_survivor_canonical_id,
             display_name = v_surv_name,
             last_updated_at = now()
       where id = v_loser.id;
      v_rows_repointed := v_rows_repointed + 1;
    else
      -- PM-173 recipe for the pair (per-canonical uniqueness guarantees at most
      -- one loser row per room, so this is always a 2-row merge).
      update inventory_items s set
        quantity_on_hand = s.quantity_on_hand + l.quantity_on_hand,
        source_breakdown = coalesce((
          select jsonb_object_agg(k, v)
          from (
            select key as k, sum(value::int) as v
            from inventory_items ii, lateral jsonb_each_text(ii.source_breakdown)
            where ii.id in (s.id, l.id)
            group by key
          ) agg
        ), '{}'::jsonb),
        reorder_point  = coalesce(s.reorder_point, l.reorder_point),
        unit           = coalesce(s.unit, l.unit),
        primary_vendor = coalesce(s.primary_vendor, l.primary_vendor),
        category       = coalesce(s.category, l.category),
        brand          = coalesce(s.brand, l.brand),
        unit_cost      = coalesce(s.unit_cost, l.unit_cost),
        last_updated_at = now()
      from inventory_items l
      where s.id = v_surv_row and l.id = v_loser.id;

      -- Repoint every child FK from the loser row BEFORE deleting it (6 of the
      -- 9 are ON DELETE CASCADE — a delete without repoint destroys audit/prices/recs).
      update inventory_changes           set inventory_item_id = v_surv_row where inventory_item_id = v_loser.id;
      update discrepancies               set inventory_item_id = v_surv_row where inventory_item_id = v_loser.id;
      update vendor_prices               set inventory_item_id = v_surv_row where inventory_item_id = v_loser.id;
      update inventory_conflicts         set inventory_item_id = v_surv_row where inventory_item_id = v_loser.id;
      update recommendations             set inventory_item_id = v_surv_row where inventory_item_id = v_loser.id;
      update reorder_threshold_proposals set inventory_item_id = v_surv_row where inventory_item_id = v_loser.id;
      update transfers                   set from_item_id = v_surv_row where from_item_id = v_loser.id;
      update transfers                   set to_item_id   = v_surv_row where to_item_id   = v_loser.id;
      update spend_events                set inventory_item_id = v_surv_row where inventory_item_id = v_loser.id;

      -- At most one is_current vendor price per (item, vendor): keep the
      -- greatest quoted_at (tie-break greatest id), demote the rest.
      update vendor_prices vp set is_current = false
      where vp.inventory_item_id = v_surv_row
        and vp.is_current = true
        and exists (
          select 1 from vendor_prices vp2
          where vp2.inventory_item_id = v_surv_row
            and vp2.vendor_id = vp.vendor_id
            and vp2.is_current = true
            and (vp2.quoted_at > vp.quoted_at
                 or (vp2.quoted_at = vp.quoted_at and vp2.id > vp.id))
        );

      -- At most one active recommendation per (item, suggested_vendor): keep
      -- the most recent, expire the rest.
      update recommendations r set status = 'expired', updated_at = now()
      where r.inventory_item_id = v_surv_row
        and r.status = 'active'
        and exists (
          select 1 from recommendations r2
          where r2.inventory_item_id = v_surv_row
            and r2.suggested_vendor_id = r.suggested_vendor_id
            and r2.status = 'active'
            and (coalesce(r2.updated_at, r2.created_at) > coalesce(r.updated_at, r.created_at)
                 or (coalesce(r2.updated_at, r2.created_at) = coalesce(r.updated_at, r.created_at)
                     and r2.id > r.id))
        );

      -- Zero-delta History marker: the loser's repointed change rows already
      -- carry the merged quantity, so a nonzero delta here would double-count.
      insert into inventory_changes
        (organization_id, inventory_item_id, quantity_delta, source, created_by, notes)
        values (v_org, v_surv_row, 0, 'manual', auth.uid(),
                'Merged duplicate SKU (+' || v_loser.quantity_on_hand || ')');

      delete from inventory_items where id = v_loser.id;
      v_rows_combined := v_rows_combined + 1;
    end if;
  end loop;

  -- Canonical-level children (org-scoped only — the shared catalog and other
  -- orgs' rows are untouched).
  update vendor_prices set canonical_item_id = p_survivor_canonical_id
   where organization_id = v_org and canonical_item_id = p_loser_canonical_id;
  update recommendations set canonical_item_id = p_survivor_canonical_id
   where organization_id = v_org and canonical_item_id = p_loser_canonical_id;
  update item_identifiers set canonical_item_id = p_survivor_canonical_id
   where organization_id = v_org and canonical_item_id = p_loser_canonical_id;

  -- Redirect bookkeeping, ordered to avoid self-loops:
  -- 1. a stale redirect FROM the survivor would become from=to under compression;
  -- 2. compress chains that pointed at the loser;
  -- 3. record loser→survivor.
  delete from canonical_redirects
   where organization_id = v_org and from_canonical_item_id = p_survivor_canonical_id;
  update canonical_redirects set to_canonical_item_id = p_survivor_canonical_id
   where organization_id = v_org and to_canonical_item_id = p_loser_canonical_id;
  insert into canonical_redirects
    (organization_id, from_canonical_item_id, to_canonical_item_id, created_by)
    values (v_org, p_loser_canonical_id, p_survivor_canonical_id, auth.uid())
    on conflict (organization_id, from_canonical_item_id)
    do update set to_canonical_item_id = excluded.to_canonical_item_id,
                  created_by = excluded.created_by,
                  created_at = now();

  return jsonb_build_object(
    'rows_combined', v_rows_combined,
    'rows_repointed', v_rows_repointed,
    'survivor_total_quantity', (
      select coalesce(sum(quantity_on_hand), 0)::int
        from inventory_items
       where organization_id = v_org
         and canonical_item_id = p_survivor_canonical_id
         and removed_at is null));
end $$;

revoke all on function merge_inventory_skus(uuid, uuid) from public, anon;
grant execute on function merge_inventory_skus(uuid, uuid) to authenticated;

-- create_inventory_item — follow org-scoped redirects so intake can never
-- resurrect a merged-away SKU. Otherwise byte-identical to the
-- 20260706170000_receiving_room.sql body (the latest definition).
create or replace function create_inventory_item(
  p_canonical_item_id  uuid,
  p_display_name       text,
  p_initial_quantity   integer,
  p_source             inventory_change_source_t,
  p_zone_id            uuid default null,
  p_room_id            uuid default null
) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_org      uuid := current_organization_id();
  v_item     uuid;
  v_room     uuid;
  v_redirect uuid;
begin
  if role_has_capability(auth.uid(), 'inventory.create') is not true then
    raise exception 'forbidden: capability';
  end if;
  if p_canonical_item_id is null then
    raise exception 'forbidden: ambiguous (canonical_item_id required)';
  end if;
  if p_source = 'camera' then
    raise exception 'forbidden: use accept_vision_detection for camera-sourced writes';
  end if;
  if p_initial_quantity < 0 then
    raise exception 'invalid: initial_quantity must be >= 0';
  end if;

  -- PM-253: an org-scoped merge may have redirected this canonical.
  select to_canonical_item_id into v_redirect
    from canonical_redirects
   where organization_id = v_org and from_canonical_item_id = p_canonical_item_id;
  if v_redirect is not null then
    p_canonical_item_id := v_redirect;
  end if;

  if p_room_id is not null then
    if not exists (select 1 from rooms where id = p_room_id and organization_id = v_org) then
      raise exception 'forbidden: room not found in org';
    end if;
    v_room := p_room_id;
  elsif p_source = 'vendor_delivery' then
    -- Invoice check-in intake: park new deliveries in Receiving for placement.
    v_room := ensure_receiving_room(v_org);
  else
    v_room := ensure_unassigned_room(v_org);
  end if;

  select id into v_item
    from inventory_items
   where organization_id = v_org
     and canonical_item_id = p_canonical_item_id
     and room_id = v_room
     and removed_at is null
   order by created_at
   limit 1;

  if v_item is null then
    insert into inventory_items
      (organization_id, canonical_item_id, display_name, zone_id, room_id,
       quantity_on_hand, source_breakdown)
      values (v_org, p_canonical_item_id, p_display_name, p_zone_id, v_room, 0, '{}'::jsonb)
      returning id into v_item;
  end if;

  if p_initial_quantity > 0 then
    perform apply_inventory_change_v2(
      v_item, p_initial_quantity, p_source,
      jsonb_build_object('kind','user_stated','ref_id', null)
    );
  end if;
  return v_item;
end $$;
