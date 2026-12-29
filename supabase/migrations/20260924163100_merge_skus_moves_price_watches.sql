-- 20260924163100_merge_skus_moves_price_watches.sql
-- PM-540: merging duplicate products moves their watched stores too.
--
-- price_watches (20260924163000) keys a catalogued product's watches on its
-- canonical id, and merge_inventory_skus re-keys every org-scoped canonical-level
-- child except that new table. After a merge the loser's watches matched no
-- stock, so the next weekly pricing sweep switched them off as orphans: the
-- stores a person chose to watch vanished without a word.
--
-- This re-creates merge_inventory_skus with the 20260713120100 body (its only
-- definition) unchanged except for one block after the item_identifiers re-key.
-- Same signature, security definer, search_path and grants.
--
-- Reversible: yes, by re-creating the previous body (20260713120100).
-- Safe on live tables: yes. CREATE OR REPLACE FUNCTION rewrites no data, and
-- the running code calls the same signature.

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

  -- PM-540: watched stores follow the product (price_watches keys a catalogued
  -- product on its canonical id). Where both products watch the same store, the
  -- survivor's row stays, on if either was watching, and the loser's goes —
  -- before the re-key, which the unique (product, store) index would refuse.
  update price_watches s set watching = true
    from price_watches l
   where s.organization_id = v_org and l.organization_id = v_org
     and s.canonical_item_id = p_survivor_canonical_id
     and l.canonical_item_id = p_loser_canonical_id
     and s.vendor_id = l.vendor_id
     and l.watching and not s.watching;
  delete from price_watches l
   where l.organization_id = v_org and l.canonical_item_id = p_loser_canonical_id
     and exists (select 1 from price_watches s
                  where s.organization_id = v_org
                    and s.canonical_item_id = p_survivor_canonical_id
                    and s.vendor_id = l.vendor_id);
  update price_watches set canonical_item_id = p_survivor_canonical_id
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
