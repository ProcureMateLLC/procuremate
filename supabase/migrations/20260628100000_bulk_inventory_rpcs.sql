-- 0106_bulk_inventory_rpcs.sql
--
-- Batch wrappers over the per-row inventory write RPCs, to replace N+1 write
-- fan-outs (per-item Promise.all loops in the app) with a single atomic call.
--
-- Pattern mirrors the existing bulk_apply_inventory_changes (0035): a jsonb
-- array param, a server-side loop that delegates to the existing per-row
-- function (so capability + org guards stay IDENTICAL), and atomic semantics —
-- a `forbidden:*` error is re-raised; any other per-row error rolls the WHOLE
-- batch back and returns { ok:false, rolledBack:true, errors:[...] }.
--
-- DRAFT — not yet applied. Apply on a Supabase branch/staging, exercise each
-- RPC, then `npm run db:types`, then rewire the app routes in a follow-up.

-- 1. Bulk metadata update (set category / zone / reorder point[s] / etc.).
--    Delegates to update_inventory_metadata (cap inventory.adjust). Fields absent
--    from an element are passed as NULL → coalesced to "keep existing", exactly
--    like the per-row RPC.
create or replace function bulk_update_inventory_metadata(p_items jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_results jsonb := '[]'::jsonb;
  v_errors  jsonb := '[]'::jsonb;
  v_i  int := 0;
  v_it jsonb;
begin
  if role_has_capability(auth.uid(), 'inventory.adjust') is not true then
    raise exception 'forbidden: capability';
  end if;
  for v_it in select * from jsonb_array_elements(p_items)
  loop
    begin
      perform update_inventory_metadata(
        (v_it->>'id')::uuid,
        v_it->>'display_name',
        v_it->>'category',
        (v_it->>'zone_id')::uuid,
        (v_it->>'reorder_point')::integer,
        v_it->>'unit',
        v_it->>'primary_vendor',
        v_it->>'brand',
        (v_it->>'room_id')::uuid
      );
      v_results := v_results || jsonb_build_object('id', v_it->>'id');
    exception when others then
      if sqlerrm like 'forbidden:%' then raise; end if;
      v_errors := v_errors || jsonb_build_object('index', v_i, 'error', sqlerrm);
      raise;
    end;
    v_i := v_i + 1;
  end loop;
  return jsonb_build_object('ok', true, 'results', v_results);
exception when others then
  if sqlerrm like 'forbidden:%' then raise; end if;
  return jsonb_build_object('ok', false, 'rolledBack', true, 'attempted', v_i + 1, 'errors', v_errors);
end $$;

revoke all on function bulk_update_inventory_metadata(jsonb) from public, anon;
grant execute on function bulk_update_inventory_metadata(jsonb) to authenticated;

-- 2. Bulk soft-remove. Delegates to soft_remove_inventory_item
--    (cap inventory.soft_remove — distinct from adjust).
create or replace function bulk_soft_remove_inventory_items(p_items jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_results jsonb := '[]'::jsonb;
  v_errors  jsonb := '[]'::jsonb;
  v_i  int := 0;
  v_it jsonb;
begin
  if role_has_capability(auth.uid(), 'inventory.soft_remove') is not true then
    raise exception 'forbidden: capability';
  end if;
  for v_it in select * from jsonb_array_elements(p_items)
  loop
    begin
      perform soft_remove_inventory_item((v_it->>'id')::uuid, v_it->>'reason');
      v_results := v_results || jsonb_build_object('id', v_it->>'id');
    exception when others then
      if sqlerrm like 'forbidden:%' then raise; end if;
      v_errors := v_errors || jsonb_build_object('index', v_i, 'error', sqlerrm);
      raise;
    end;
    v_i := v_i + 1;
  end loop;
  return jsonb_build_object('ok', true, 'results', v_results);
exception when others then
  if sqlerrm like 'forbidden:%' then raise; end if;
  return jsonb_build_object('ok', false, 'rolledBack', true, 'attempted', v_i + 1, 'errors', v_errors);
end $$;

revoke all on function bulk_soft_remove_inventory_items(jsonb) from public, anon;
grant execute on function bulk_soft_remove_inventory_items(jsonb) to authenticated;

-- 3. Bulk transfer. Delegates to apply_transfer (cap inventory.adjust), collecting
--    each call's jsonb result. Source defaults to 'manual' when absent.
create or replace function bulk_apply_transfers(p_transfers jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_results jsonb := '[]'::jsonb;
  v_errors  jsonb := '[]'::jsonb;
  v_i  int := 0;
  v_t  jsonb;
  v_r  jsonb;
begin
  if role_has_capability(auth.uid(), 'inventory.adjust') is not true then
    raise exception 'forbidden: capability';
  end if;
  for v_t in select * from jsonb_array_elements(p_transfers)
  loop
    begin
      v_r := apply_transfer(
        (v_t->>'from_item')::uuid,
        (v_t->>'to_room_id')::uuid,
        (v_t->>'quantity')::integer,
        coalesce((v_t->>'source')::transfer_source_t, 'manual'::transfer_source_t),
        (v_t->>'confidence')::numeric,
        v_t->>'notes'
      );
      v_results := v_results || v_r;
    exception when others then
      if sqlerrm like 'forbidden:%' then raise; end if;
      v_errors := v_errors || jsonb_build_object('index', v_i, 'error', sqlerrm);
      raise;
    end;
    v_i := v_i + 1;
  end loop;
  return jsonb_build_object('ok', true, 'results', v_results);
exception when others then
  if sqlerrm like 'forbidden:%' then raise; end if;
  return jsonb_build_object('ok', false, 'rolledBack', true, 'attempted', v_i + 1, 'errors', v_errors);
end $$;

revoke all on function bulk_apply_transfers(jsonb) from public, anon;
grant execute on function bulk_apply_transfers(jsonb) to authenticated;

-- 4. Bulk create. Delegates to create_inventory_item (cap inventory.create),
--    collecting the returned item ids (merge-on-add still applies per row).
create or replace function bulk_create_inventory_items(p_items jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_results jsonb := '[]'::jsonb;
  v_errors  jsonb := '[]'::jsonb;
  v_i  int := 0;
  v_it jsonb;
  v_id uuid;
begin
  if role_has_capability(auth.uid(), 'inventory.create') is not true then
    raise exception 'forbidden: capability';
  end if;
  for v_it in select * from jsonb_array_elements(p_items)
  loop
    begin
      v_id := create_inventory_item(
        (v_it->>'canonical_item_id')::uuid,
        v_it->>'display_name',
        (v_it->>'initial_quantity')::integer,
        (v_it->>'source')::inventory_change_source_t,
        (v_it->>'zone_id')::uuid,
        (v_it->>'room_id')::uuid
      );
      v_results := v_results || jsonb_build_object('id', v_id);
    exception when others then
      if sqlerrm like 'forbidden:%' then raise; end if;
      v_errors := v_errors || jsonb_build_object('index', v_i, 'error', sqlerrm);
      raise;
    end;
    v_i := v_i + 1;
  end loop;
  return jsonb_build_object('ok', true, 'results', v_results);
exception when others then
  if sqlerrm like 'forbidden:%' then raise; end if;
  return jsonb_build_object('ok', false, 'rolledBack', true, 'attempted', v_i + 1, 'errors', v_errors);
end $$;

revoke all on function bulk_create_inventory_items(jsonb) from public, anon;
grant execute on function bulk_create_inventory_items(jsonb) to authenticated;

-- 5. Bulk vendor + price upsert. Ports the find-prices route logic into SQL:
--    case-insensitive vendor dedup by (org, lower(name)); insert the vendor when
--    new; SKIP the price when the (matched or newly-inserted) vendor is flagged
--    is_retailer = false; otherwise insert vendor_prices. The app passes the
--    already-classified fields per offer (tier / verify / is_retailer / website /
--    trust_score) — this RPC does not re-classify.
--    NOTE FOR REVIEW: capability gate set to inventory.adjust to match the buy
--    route's writer role; confirm against the find-prices route's auth at apply.
create or replace function bulk_upsert_vendor_prices(p_offers jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_org         uuid := current_organization_id();
  v_results     jsonb := '[]'::jsonb;
  v_errors      jsonb := '[]'::jsonb;
  v_i           int := 0;
  v_o           jsonb;
  v_vendor_id   uuid;
  v_is_retailer boolean;
begin
  if role_has_capability(auth.uid(), 'inventory.adjust') is not true then
    raise exception 'forbidden: capability';
  end if;
  for v_o in select * from jsonb_array_elements(p_offers)
  loop
    begin
      select id, is_retailer into v_vendor_id, v_is_retailer
        from vendors
       where organization_id = v_org
         and lower(name) = lower(v_o->>'vendor')
       limit 1;

      if v_vendor_id is null then
        insert into vendors
          (organization_id, name, website, trust_score, default_lead_days,
           is_default, tier, verify_before_ordering, is_retailer)
          values (
            v_org,
            v_o->>'vendor',
            v_o->>'website',
            coalesce((v_o->>'trust_score')::integer, 80),
            3,
            false,
            (v_o->>'tier')::integer,
            coalesce((v_o->>'verify_before_ordering')::boolean, false),
            (v_o->>'is_retailer')::boolean
          )
          returning id, is_retailer into v_vendor_id, v_is_retailer;
      end if;

      -- Non-retailer vendors never get a price persisted (matches the route).
      if v_is_retailer is false then
        v_results := v_results || jsonb_build_object('vendor_id', v_vendor_id, 'skipped', true);
      else
        insert into vendor_prices
          (organization_id, vendor_id, inventory_item_id, unit_price, pack_size,
           shipping, currency, source, notes)
          values (
            v_org,
            v_vendor_id,
            (v_o->>'inventory_item_id')::uuid,
            (v_o->>'unit_price')::numeric,
            (v_o->>'pack_size')::integer,
            (v_o->>'shipping')::numeric,
            v_o->>'currency',
            v_o->>'source',
            v_o->>'notes'
          );
        v_results := v_results || jsonb_build_object('vendor_id', v_vendor_id, 'skipped', false);
      end if;
    exception when others then
      if sqlerrm like 'forbidden:%' then raise; end if;
      v_errors := v_errors || jsonb_build_object('index', v_i, 'error', sqlerrm);
      raise;
    end;
    v_i := v_i + 1;
  end loop;
  return jsonb_build_object('ok', true, 'results', v_results);
exception when others then
  if sqlerrm like 'forbidden:%' then raise; end if;
  return jsonb_build_object('ok', false, 'rolledBack', true, 'attempted', v_i + 1, 'errors', v_errors);
end $$;

revoke all on function bulk_upsert_vendor_prices(jsonb) from public, anon;
grant execute on function bulk_upsert_vendor_prices(jsonb) to authenticated;
