-- PM-173: collapse existing duplicate inventory_items per (org, canonical_item_id, room_id).
--
-- Irreversible, one-time backfill. For each active duplicate group it keeps the OLDEST
-- row as survivor, sums quantity_on_hand + source_breakdown, reconciles differing fields
-- (survivor-first, else oldest non-null), REPOINTS every child FK to the survivor BEFORE
-- deleting the losers (6 of the 9 are ON DELETE CASCADE — a delete without repoint would
-- destroy audit/prices/recs), cleans up per-item collisions, deletes the losers, then adds
-- the partial unique index that makes recurrence impossible. Atomic: any error rolls the
-- whole migration back. Idempotent: after one run no group has >1 active row, and the
-- index uses IF NOT EXISTS.
do $$
declare
  g record;
  v_survivor uuid;
  v_losers uuid[];
begin
  for g in
    select organization_id, canonical_item_id, room_id
    from inventory_items
    where canonical_item_id is not null and removed_at is null
    group by organization_id, canonical_item_id, room_id
    having count(*) > 1
  loop
    -- Survivor = oldest row (tie-break lowest id); matches merge-on-add ordering.
    select id into v_survivor
    from inventory_items
    where organization_id = g.organization_id
      and canonical_item_id = g.canonical_item_id
      and room_id is not distinct from g.room_id
      and removed_at is null
    order by created_at asc, id asc
    limit 1;

    select array_agg(id) into v_losers
    from inventory_items
    where organization_id = g.organization_id
      and canonical_item_id = g.canonical_item_id
      and room_id is not distinct from g.room_id
      and removed_at is null
      and id <> v_survivor;

    -- Merge quantity + source_breakdown + reconciled fields into the survivor.
    update inventory_items s set
      quantity_on_hand = (
        select coalesce(sum(quantity_on_hand), 0)::int
        from inventory_items
        where id = v_survivor or id = any(v_losers)
      ),
      source_breakdown = coalesce((
        select jsonb_object_agg(k, v)
        from (
          select key as k, sum(value::int) as v
          from inventory_items ii, lateral jsonb_each_text(ii.source_breakdown)
          where ii.id = v_survivor or ii.id = any(v_losers)
          group by key
        ) agg
      ), '{}'::jsonb),
      reorder_point = coalesce(s.reorder_point, (
        select reorder_point from inventory_items
        where id = any(v_losers) and reorder_point is not null
        order by created_at asc limit 1)),
      unit = coalesce(s.unit, (
        select unit from inventory_items
        where id = any(v_losers) and unit is not null
        order by created_at asc limit 1)),
      primary_vendor = coalesce(s.primary_vendor, (
        select primary_vendor from inventory_items
        where id = any(v_losers) and primary_vendor is not null
        order by created_at asc limit 1)),
      category = coalesce(s.category, (
        select category from inventory_items
        where id = any(v_losers) and category is not null
        order by created_at asc limit 1)),
      brand = coalesce(s.brand, (
        select brand from inventory_items
        where id = any(v_losers) and brand is not null
        order by created_at asc limit 1)),
      unit_cost = coalesce(s.unit_cost, (
        select unit_cost from inventory_items
        where id = any(v_losers) and unit_cost is not null
        order by created_at asc limit 1))
    where s.id = v_survivor;

    -- Repoint every child FK from losers to survivor (before any delete).
    update inventory_changes           set inventory_item_id = v_survivor where inventory_item_id = any(v_losers);
    update discrepancies               set inventory_item_id = v_survivor where inventory_item_id = any(v_losers);
    update vendor_prices               set inventory_item_id = v_survivor where inventory_item_id = any(v_losers);
    update inventory_conflicts         set inventory_item_id = v_survivor where inventory_item_id = any(v_losers);
    update recommendations             set inventory_item_id = v_survivor where inventory_item_id = any(v_losers);
    update reorder_threshold_proposals set inventory_item_id = v_survivor where inventory_item_id = any(v_losers);
    update transfers                   set from_item_id = v_survivor where from_item_id = any(v_losers);
    update transfers                   set to_item_id   = v_survivor where to_item_id   = any(v_losers);
    update spend_events                set inventory_item_id = v_survivor where inventory_item_id = any(v_losers);

    -- Collision cleanup: at most one is_current vendor_price per (item, vendor) —
    -- keep the greatest quoted_at (tie-break greatest id), demote the rest.
    update vendor_prices vp set is_current = false
    where vp.inventory_item_id = v_survivor
      and vp.is_current = true
      and exists (
        select 1 from vendor_prices vp2
        where vp2.inventory_item_id = v_survivor
          and vp2.vendor_id = vp.vendor_id
          and vp2.is_current = true
          and (vp2.quoted_at > vp.quoted_at
               or (vp2.quoted_at = vp.quoted_at and vp2.id > vp.id))
      );

    -- Collision cleanup: at most one active recommendation per (item, suggested_vendor) —
    -- keep the most recent, expire the rest.
    update recommendations r set status = 'expired', updated_at = now()
    where r.inventory_item_id = v_survivor
      and r.status = 'active'
      and exists (
        select 1 from recommendations r2
        where r2.inventory_item_id = v_survivor
          and r2.suggested_vendor_id = r.suggested_vendor_id
          and r2.status = 'active'
          and (coalesce(r2.updated_at, r2.created_at) > coalesce(r.updated_at, r.created_at)
               or (coalesce(r2.updated_at, r2.created_at) = coalesce(r.updated_at, r.created_at)
                   and r2.id > r.id))
      );

    -- Delete the losers (every child repointed → nothing cascades).
    delete from inventory_items where id = any(v_losers);
  end loop;

  -- The guarantee: one active row per (org, canonical_item_id, room_id).
  create unique index if not exists inventory_items_org_canonical_room_uidx
    on inventory_items (organization_id, canonical_item_id, room_id)
    where canonical_item_id is not null and removed_at is null;
end $$;
