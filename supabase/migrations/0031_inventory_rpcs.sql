-- =============================================================================
-- 0031_inventory_rpcs — the gated RPC layer + REVOKE direct writes.
-- Every gated write goes through a named security-definer function.
-- Authenticated users get EXECUTE on these and NOTHING on the tables.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- create_inventory_item
-- ---------------------------------------------------------------------------
create or replace function create_inventory_item(
  p_canonical_item_id  uuid,
  p_display_name       text,
  p_initial_quantity   integer,
  p_source             inventory_change_source_t,
  p_zone_id            uuid default null
) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := current_organization_id();
  v_item uuid;
begin
  if not role_has_capability(auth.uid(), 'inventory.create') then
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

  insert into inventory_items
    (organization_id, canonical_item_id, display_name, zone_id, quantity_on_hand, source_breakdown)
    values (v_org, p_canonical_item_id, p_display_name, p_zone_id, 0, '{}'::jsonb)
    returning id into v_item;

  if p_initial_quantity > 0 then
    perform apply_inventory_change_v2(
      v_item, p_initial_quantity, p_source,
      jsonb_build_object('kind','user_stated','ref_id', null)
    );
  end if;
  return v_item;
end $$;
grant execute on function create_inventory_item(uuid,text,integer,inventory_change_source_t,uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- apply_inventory_change_v2 — proof-of-resolution gated change
-- ---------------------------------------------------------------------------
create or replace function apply_inventory_change_v2(
  p_item              uuid,
  p_delta             integer,
  p_source            inventory_change_source_t,
  p_resolution_proof  jsonb
) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := current_organization_id();
  v_kind text := p_resolution_proof->>'kind';
  v_ref  uuid := nullif(p_resolution_proof->>'ref_id','')::uuid;
  v_threshold numeric;
  v_change uuid;
begin
  if not role_has_capability(auth.uid(), 'inventory.adjust') then
    raise exception 'forbidden: capability';
  end if;
  if p_delta = 0 then
    raise exception 'invalid: delta must be non-zero';
  end if;
  if (select removed_at from inventory_items where id = p_item and organization_id = v_org) is not null then
    raise exception 'forbidden: item soft-removed';
  end if;

  if v_kind = 'invoice' then
    if not exists (
      select 1 from invoices
       where id = v_ref and review_status = 'approved' and organization_id = v_org
    ) then raise exception 'forbidden: proof (invoice not approved or wrong org)';
    end if;
  elsif v_kind = 'vision_high' then
    v_threshold := (org_setting(v_org, 'vision.confidence_high_threshold') #>> '{}')::numeric;
    if not exists (
      select 1 from camera_events
       where id = v_ref and organization_id = v_org and coalesce(ai_confidence, 0) >= v_threshold
    ) then raise exception 'forbidden: proof (vision_high threshold not met)';
    end if;
  elsif v_kind = 'vision_verified' then
    if not exists (
      select 1 from camera_events
       where id = v_ref and organization_id = v_org and status = 'approved' and reviewed_by is not null
    ) then raise exception 'forbidden: proof (vision_verified: needs approved status + reviewer)';
    end if;
  elsif v_kind = 'user_stated' then
    if p_source in ('camera','vendor_delivery','purchased') then
      raise exception 'forbidden: proof (user_stated incompatible with source=%)', p_source;
    end if;
  elsif v_kind = 'user_confirmed' then
    null;
  else
    raise exception 'forbidden: proof.kind missing or unknown';
  end if;

  v_change := apply_inventory_change(
    v_org, p_item, p_delta, p_source, null::uuid, p_resolution_proof::text, auth.uid()
  );
  return v_change;
end $$;
grant execute on function apply_inventory_change_v2(uuid,integer,inventory_change_source_t,jsonb) to authenticated;

-- ---------------------------------------------------------------------------
-- soft_remove_inventory_item
-- ---------------------------------------------------------------------------
create or replace function soft_remove_inventory_item(p_item uuid, p_reason text default null)
returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid := current_organization_id();
begin
  if not role_has_capability(auth.uid(), 'inventory.soft_remove') then
    raise exception 'forbidden: capability';
  end if;
  update inventory_items
     set removed_at = now(), removed_by = auth.uid(), removed_reason = p_reason
   where id = p_item and organization_id = v_org and removed_at is null;
  if not found then
    raise exception 'forbidden: item not found in org or already removed';
  end if;
end $$;
grant execute on function soft_remove_inventory_item(uuid, text) to authenticated;

-- ---------------------------------------------------------------------------
-- update_inventory_metadata
-- ---------------------------------------------------------------------------
create or replace function update_inventory_metadata(
  p_item          uuid,
  p_display_name  text default null,
  p_category      text default null,
  p_zone_id       uuid default null
) returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid := current_organization_id();
begin
  if not role_has_capability(auth.uid(), 'inventory.adjust') then
    raise exception 'forbidden: capability';
  end if;
  update inventory_items
     set display_name = coalesce(p_display_name, display_name),
         category     = coalesce(p_category, category),
         zone_id      = coalesce(p_zone_id, zone_id),
         last_updated_at = now()
   where id = p_item and organization_id = v_org and removed_at is null;
  if not found then
    raise exception 'forbidden: item not found in org or removed';
  end if;
end $$;
grant execute on function update_inventory_metadata(uuid,text,text,uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- confirm_invoice_parse — the only path that produces kind='invoice' proofs.
-- ---------------------------------------------------------------------------
create or replace function confirm_invoice_parse(p_invoice uuid, p_confirmed_lines jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := current_organization_id();
  v_line jsonb;
  v_item uuid;
  v_qty  integer;
begin
  if not role_has_capability(auth.uid(), 'invoice.confirm') then
    raise exception 'forbidden: capability';
  end if;
  update invoices
     set review_status = 'approved'
   where id = p_invoice and organization_id = v_org;
  if not found then
    raise exception 'forbidden: invoice not in org';
  end if;

  for v_line in select * from jsonb_array_elements(p_confirmed_lines)
  loop
    v_item := nullif(v_line->>'inventory_item_id','')::uuid;
    v_qty  := (v_line->>'quantity')::integer;
    if v_item is null or v_qty is null or v_qty <= 0 then
      raise exception 'invalid line: %', v_line;
    end if;
    perform apply_inventory_change_v2(
      v_item, v_qty, 'purchased',
      jsonb_build_object('kind','invoice','ref_id', p_invoice)
    );
  end loop;
end $$;
grant execute on function confirm_invoice_parse(uuid, jsonb) to authenticated;

-- ---------------------------------------------------------------------------
-- accept_vision_detection — mixed-batch friendly
-- ---------------------------------------------------------------------------
create or replace function accept_vision_detection(p_camera_event uuid, p_detections jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := current_organization_id();
  v_high numeric;
  v_event_status camera_event_status_t := 'approved';
  v_d jsonb;
  v_item uuid;
  v_qty integer;
  v_conf numeric;
  v_user_conf boolean;
begin
  if not role_has_capability(auth.uid(), 'vision.accept') then
    raise exception 'forbidden: capability';
  end if;
  if not exists (select 1 from camera_events where id = p_camera_event and organization_id = v_org) then
    raise exception 'forbidden: event not in org';
  end if;
  v_high := (org_setting(v_org, 'vision.confidence_high_threshold') #>> '{}')::numeric;

  for v_d in select * from jsonb_array_elements(p_detections)
  loop
    v_item := nullif(v_d->>'inventory_item_id','')::uuid;
    v_qty  := (v_d->>'quantity')::integer;
    v_conf := (v_d->>'confidence')::numeric;
    v_user_conf := coalesce((v_d->>'user_confirmed')::boolean, false);

    if v_conf >= v_high then
      perform apply_inventory_change_v2(
        v_item, v_qty, 'camera',
        jsonb_build_object('kind','vision_high','ref_id', p_camera_event)
      );
    elsif v_user_conf then
      update camera_events set status='approved', reviewed_by = auth.uid(), reviewed_at = now()
       where id = p_camera_event;
      perform apply_inventory_change_v2(
        v_item, v_qty, 'camera',
        jsonb_build_object('kind','vision_verified','ref_id', p_camera_event)
      );
    else
      v_event_status := 'needs_review';
    end if;
  end loop;

  update camera_events set status = v_event_status where id = p_camera_event;
end $$;
grant execute on function accept_vision_detection(uuid, jsonb) to authenticated;

-- ---------------------------------------------------------------------------
-- resolve_conflict
-- ---------------------------------------------------------------------------
create or replace function resolve_conflict(p_conflict uuid, p_resolution jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := current_organization_id();
  v_item uuid;
  v_chosen text;
  v_count integer;
  v_current integer;
  v_delta integer;
begin
  if not role_has_capability(auth.uid(), 'conflict.resolve') then
    raise exception 'forbidden: capability';
  end if;
  select inventory_item_id into v_item from inventory_conflicts
   where id = p_conflict and organization_id = v_org and resolved_at is null;
  if v_item is null then
    raise exception 'forbidden: conflict not in org or already resolved';
  end if;
  v_chosen := p_resolution->>'chosen';
  if v_chosen = 'custom' then
    v_count := (p_resolution->>'count')::integer;
  elsif v_chosen = 'a' then
    v_count := ((select value_a from inventory_conflicts where id = p_conflict)->>'count')::integer;
  elsif v_chosen = 'b' then
    v_count := ((select value_b from inventory_conflicts where id = p_conflict)->>'count')::integer;
  else
    raise exception 'invalid: chosen must be a|b|custom';
  end if;

  update inventory_conflicts
     set resolved_at = now(), resolved_by = auth.uid(), resolution = p_resolution
   where id = p_conflict;

  select quantity_on_hand into v_current from inventory_items where id = v_item;
  v_delta := v_count - v_current;
  if v_delta <> 0 then
    perform apply_inventory_change_v2(
      v_item, v_delta, 'manual',
      jsonb_build_object('kind','user_confirmed','ref_id', p_conflict)
    );
  end if;
end $$;
grant execute on function resolve_conflict(uuid, jsonb) to authenticated;

-- ---------------------------------------------------------------------------
-- Identifier helpers
-- ---------------------------------------------------------------------------
create or replace function resolve_identifier(p_raw text, p_hint identifier_type_t)
returns table(type identifier_type_t, value text)
language plpgsql immutable as $$
declare
  v_len int := length(coalesce(p_raw, ''));
begin
  if v_len = 12 then
    return query select 'upc'::identifier_type_t, p_raw;
  elsif v_len = 13 then
    return query select 'ean'::identifier_type_t, p_raw;
  elsif v_len = 14 then
    return query select 'gtin'::identifier_type_t, p_raw;
  elsif v_len = 11 then
    return query select 'ndc'::identifier_type_t, p_raw;
  elsif p_hint is not null then
    return query select p_hint, p_raw;
  else
    raise exception 'unclassifiable identifier: %', p_raw;
  end if;
end $$;
grant execute on function resolve_identifier(text, identifier_type_t) to authenticated;

create or replace function upsert_item_identifier(
  p_canonical_item   uuid,
  p_identifier_type  identifier_type_t,
  p_raw_value        text,
  p_vendor_id        uuid default null,
  p_source           text default 'manual'
) returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := current_organization_id();
  v_id uuid;
  v_t identifier_type_t := p_identifier_type;
  v_v text := p_raw_value;
begin
  if not role_has_capability(auth.uid(), 'inventory.adjust') then
    raise exception 'forbidden: capability';
  end if;
  if p_identifier_type in ('upc','ean','gtin','ndc') then
    select type, value into v_t, v_v from resolve_identifier(p_raw_value, p_identifier_type);
  end if;
  insert into item_identifiers
    (canonical_item_id, identifier_type, identifier_value, vendor_id, organization_id, source)
    values (p_canonical_item, v_t, v_v, p_vendor_id,
            case when v_t in ('vendor_sku','custom') then v_org else null end,
            p_source)
    on conflict (identifier_type, identifier_value,
                 coalesce(organization_id, nil_uuid()),
                 coalesce(vendor_id, nil_uuid()))
    do update set source = excluded.source, verified_at = now()
    returning id into v_id;
  return v_id;
end $$;
grant execute on function upsert_item_identifier(uuid, identifier_type_t, text, uuid, text) to authenticated;

-- ---------------------------------------------------------------------------
-- Reorder threshold contract
-- ---------------------------------------------------------------------------
create or replace function propose_reorder_threshold(p_item uuid, p_suggested integer, p_basis jsonb)
returns uuid language plpgsql security definer set search_path = public as $$
declare v_id uuid;
begin
  if auth.role() <> 'service_role' then
    raise exception 'forbidden: service-role required';
  end if;
  update reorder_threshold_proposals
     set status = 'superseded'
   where inventory_item_id = p_item and status = 'pending';

  insert into reorder_threshold_proposals
    (organization_id, inventory_item_id, suggested_value, basis)
    select organization_id, p_item, p_suggested, p_basis
      from inventory_items where id = p_item
    returning id into v_id;
  return v_id;
end $$;
revoke execute on function propose_reorder_threshold(uuid, integer, jsonb) from public, anon;
grant execute on function propose_reorder_threshold(uuid, integer, jsonb) to service_role;

create or replace function confirm_reorder_threshold(p_proposal uuid, p_final integer)
returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid := current_organization_id(); v_item uuid;
begin
  if not role_has_capability(auth.uid(), 'settings.write') then
    raise exception 'forbidden: capability';
  end if;
  select inventory_item_id into v_item from reorder_threshold_proposals
   where id = p_proposal and organization_id = v_org and status = 'pending';
  if v_item is null then
    raise exception 'forbidden: proposal not in org or not pending';
  end if;
  update inventory_items set reorder_point = p_final where id = v_item;
  update reorder_threshold_proposals
     set status = 'accepted', final_value = p_final,
         decided_at = now(), decided_by = auth.uid()
   where id = p_proposal;
end $$;
grant execute on function confirm_reorder_threshold(uuid, integer) to authenticated;

-- ---------------------------------------------------------------------------
-- Recommendation actions
-- ---------------------------------------------------------------------------
create or replace function accept_recommendation(p_rec uuid, p_note text default null)
returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid := current_organization_id();
begin
  if not role_has_capability(auth.uid(), 'recommendation.act') then
    raise exception 'forbidden: capability';
  end if;
  update recommendations
     set status = 'accepted', accepted_at = now(), updated_at = now()
   where id = p_rec and organization_id = v_org and status = 'active';
  if not found then raise exception 'forbidden: rec not active or not in org'; end if;
end $$;
grant execute on function accept_recommendation(uuid, text) to authenticated;

create or replace function dismiss_recommendation(p_rec uuid, p_note text default null)
returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid := current_organization_id();
begin
  if not role_has_capability(auth.uid(), 'recommendation.act') then
    raise exception 'forbidden: capability';
  end if;
  update recommendations
     set status = 'dismissed', dismissed_at = now(), updated_at = now()
   where id = p_rec and organization_id = v_org and status in ('active','snoozed');
  if not found then raise exception 'forbidden: rec not in active/snoozed or not in org'; end if;
end $$;
grant execute on function dismiss_recommendation(uuid, text) to authenticated;

create or replace function snooze_recommendation(p_rec uuid, p_until timestamptz)
returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid := current_organization_id();
begin
  if not role_has_capability(auth.uid(), 'recommendation.act') then
    raise exception 'forbidden: capability';
  end if;
  if p_until <= now() then raise exception 'invalid: until must be in the future'; end if;
  update recommendations
     set status = 'snoozed', snoozed_until = p_until, updated_at = now()
   where id = p_rec and organization_id = v_org and status = 'active';
  if not found then raise exception 'forbidden: rec not active or not in org'; end if;
end $$;
grant execute on function snooze_recommendation(uuid, timestamptz) to authenticated;

-- ---------------------------------------------------------------------------
-- Engine RPCs (service-role only)
-- ---------------------------------------------------------------------------
create or replace function engine_resurface_snoozed()
returns integer language plpgsql security definer set search_path = public as $$
declare v_count integer;
begin
  if auth.role() <> 'service_role' then
    raise exception 'forbidden: service-role required';
  end if;
  with x as (
    update recommendations
       set status = 'active', snoozed_until = null, updated_at = now()
     where status = 'snoozed' and snoozed_until <= now()
     returning id, organization_id
  )
  select count(*) into v_count from x;
  insert into audit_log (organization_id, actor, action, target_type, target_id, metadata)
    select organization_id, 'engine', 'recommendation.resurfaced_snoozed', 'recommendations', id, '{}'::jsonb
      from recommendations where status = 'active' and updated_at > now() - interval '1 minute' and snoozed_until is null;
  return v_count;
end $$;
revoke execute on function engine_resurface_snoozed() from public, anon, authenticated;
grant execute on function engine_resurface_snoozed() to service_role;

create or replace function engine_expire_stale(p_org uuid)
returns integer language plpgsql security definer set search_path = public as $$
declare v_count integer;
begin
  if auth.role() <> 'service_role' then
    raise exception 'forbidden: service-role required';
  end if;
  with x as (
    update recommendations
       set status = 'expired', updated_at = now()
     where organization_id = p_org and status = 'active'
       and last_verified_at < now() - (
         (select coalesce((value #>> '{}')::interval, '14 days'::interval)
            from org_settings where organization_id = p_org and key = 'recommendation.stale_window')
       )
     returning id
  )
  select count(*) into v_count from x;
  return v_count;
end $$;
revoke execute on function engine_expire_stale(uuid) from public, anon, authenticated;
grant execute on function engine_expire_stale(uuid) to service_role;

create or replace function engine_recreate_dismissed(p_original uuid)
returns uuid language plpgsql security definer set search_path = public as $$
declare v_new uuid;
begin
  if auth.role() <> 'service_role' then
    raise exception 'forbidden: service-role required';
  end if;
  insert into recommendations
    (organization_id, inventory_item_id, canonical_item_id, current_vendor_id, suggested_vendor_id,
     current_unit_price, suggested_unit_price, suggested_shipping, suggested_taxes_fees, suggested_landed_cost,
     est_annual_savings, urgency_level, days_until_stockout, kind, why, shipping_impact, consolidation_impact,
     price_source_id, last_verified_at, status, recreated_from_id)
    select organization_id, inventory_item_id, canonical_item_id, current_vendor_id, suggested_vendor_id,
           current_unit_price, suggested_unit_price, suggested_shipping, suggested_taxes_fees, suggested_landed_cost,
           est_annual_savings, urgency_level, days_until_stockout, kind, why, shipping_impact, consolidation_impact,
           price_source_id, now(), 'active', p_original
      from recommendations where id = p_original and status = 'dismissed'
    returning id into v_new;
  if v_new is null then
    raise exception 'forbidden: source not found or not dismissed';
  end if;
  return v_new;
end $$;
revoke execute on function engine_recreate_dismissed(uuid) from public, anon, authenticated;
grant execute on function engine_recreate_dismissed(uuid) to service_role;

-- ---------------------------------------------------------------------------
-- Bulk RPC — atomic; returns success or rolledBack failure.
-- ---------------------------------------------------------------------------
create or replace function bulk_apply_inventory_changes(p_changes jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_results jsonb := '[]'::jsonb;
  v_errors  jsonb := '[]'::jsonb;
  v_i int := 0;
  v_change jsonb;
  v_change_id uuid;
begin
  if not role_has_capability(auth.uid(), 'inventory.adjust') then
    raise exception 'forbidden: capability';
  end if;
  for v_change in select * from jsonb_array_elements(p_changes)
  loop
    begin
      v_change_id := apply_inventory_change_v2(
        (v_change->>'item')::uuid,
        (v_change->>'delta')::integer,
        (v_change->>'source')::inventory_change_source_t,
        v_change->'resolution_proof'
      );
      v_results := v_results || jsonb_build_object('change_id', v_change_id);
    exception when others then
      v_errors := v_errors || jsonb_build_object('index', v_i, 'error', sqlerrm);
      raise;
    end;
    v_i := v_i + 1;
  end loop;
  return jsonb_build_object('ok', true, 'results', v_results);
exception when others then
  return jsonb_build_object('ok', false, 'rolledBack', true, 'attempted', v_i + 1, 'errors', v_errors);
end $$;
grant execute on function bulk_apply_inventory_changes(jsonb) to authenticated;

-- ---------------------------------------------------------------------------
-- REVOKE direct writes — the lockdown step
-- ---------------------------------------------------------------------------
revoke insert, update, delete on inventory_items         from authenticated;
revoke insert, update, delete on inventory_changes       from authenticated;
revoke insert, update, delete on recommendations         from authenticated;
revoke insert, update, delete on inventory_conflicts     from authenticated;
revoke insert, update, delete on reorder_threshold_proposals from authenticated;
revoke insert, update, delete on item_identifiers        from authenticated;
revoke insert, update, delete on org_settings            from authenticated;
revoke insert, update, delete on role_capabilities       from authenticated;
