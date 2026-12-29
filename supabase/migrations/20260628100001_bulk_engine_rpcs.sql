-- 0107_bulk_engine_rpcs.sql
--
-- Batch wrappers over the per-row ENGINE write RPCs (the buy-agent sweeps), to
-- replace per-rec/per-item Promise.all + for-loop fan-outs with a single call.
--
-- These mirror the engine guard family (engine_set_verdict / engine_update_rec_
-- urgency / propose_reorder_threshold): NO current_organization_id() (service
-- role has none) — tenant isolation is via a p_org param + WHERE organization_id
-- = p_org scoping, and execute is granted to service_role ONLY.
--
-- DRAFT — not yet applied. Apply on a Supabase branch/staging, exercise each
-- RPC, then `npm run db:types`, then rewire the buy-agent sweeps in a follow-up.

-- 6. Bulk verdict writes. Same WHERE-scoped UPDATE as engine_set_verdict, looped.
--    A rec id that doesn't belong to p_org (or isn't active) is silently a no-op.
create or replace function engine_set_verdicts(p_org uuid, p_verdicts jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare v_v jsonb;
begin
  for v_v in select * from jsonb_array_elements(p_verdicts)
  loop
    update recommendations
       set verdict             = v_v->>'verdict',
           substitute_tier     = v_v->>'substitute_tier',
           price_context       = v_v->'price_context',
           verdict_reason      = v_v->>'verdict_reason',
           verdict_computed_at = now(),
           updated_at          = now()
     where id              = (v_v->>'rec')::uuid
       and organization_id = p_org
       and status          = 'active';
  end loop;
end $$;

revoke execute on function engine_set_verdicts(uuid, jsonb) from public, anon, authenticated;
grant  execute on function engine_set_verdicts(uuid, jsonb) to service_role;

-- 7. Bulk urgency writes. Keeps the per-item urgency_frozen freeze check, then the
--    same WHERE-scoped UPDATE as engine_update_rec_urgency, looped.
create or replace function engine_update_rec_urgencies(p_org uuid, p_items jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_it     jsonb;
  v_item   uuid;
begin
  for v_it in select * from jsonb_array_elements(p_items)
  loop
    v_item := (v_it->>'inventory_item')::uuid;

    -- Conflict freeze: never escalate urgency for an item with an unresolved conflict.
    if exists (
      select 1 from inventory_items
       where id = v_item and organization_id = p_org and urgency_frozen = true
    ) then
      continue;
    end if;

    update recommendations
       set urgency_level       = (v_it->>'urgency')::urgency_level_t,
           days_until_stockout = (v_it->>'days_until_stockout')::integer,
           updated_at          = now()
     where organization_id   = p_org
       and inventory_item_id = v_item
       and status            = 'active';
  end loop;
end $$;

revoke execute on function engine_update_rec_urgencies(uuid, jsonb) from public, anon, authenticated;
grant  execute on function engine_update_rec_urgencies(uuid, jsonb) to service_role;

-- 8. Bulk reorder-threshold proposals. Same supersede-then-insert as
--    propose_reorder_threshold, looped; service-role gated. Returns the new ids.
create or replace function bulk_propose_reorder_thresholds(p_items jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_it      jsonb;
  v_item    uuid;
  v_id      uuid;
  v_results jsonb := '[]'::jsonb;
begin
  if auth.role() <> 'service_role' then
    raise exception 'forbidden: service-role required';
  end if;
  for v_it in select * from jsonb_array_elements(p_items)
  loop
    v_item := (v_it->>'item')::uuid;

    update reorder_threshold_proposals
       set status = 'superseded'
     where inventory_item_id = v_item and status = 'pending';

    insert into reorder_threshold_proposals
      (organization_id, inventory_item_id, suggested_value, basis)
      select organization_id, v_item, (v_it->>'suggested')::integer, v_it->'basis'
        from inventory_items where id = v_item
      returning id into v_id;

    v_results := v_results || jsonb_build_object('item', v_item, 'proposal_id', v_id);
  end loop;
  return jsonb_build_object('ok', true, 'results', v_results);
end $$;

revoke execute on function bulk_propose_reorder_thresholds(jsonb) from public, anon, authenticated;
grant  execute on function bulk_propose_reorder_thresholds(jsonb) to service_role;
