-- =============================================================================
-- 0035_capability_null_safety — eliminate the silent auth-bypass that
-- role_has_capability(...) can produce when no role_capabilities row exists.
--
-- Two-layer fix per spec docs/superpowers/specs/2026-05-23-capability-null-safety-design.md:
--   (1) Function-level: outer COALESCE so role_has_capability NEVER returns NULL
--   (2) Callsite-level: `is not true` pattern across all gated RPCs from 0031/0032
--       so a future regression to the function-level guarantee can't undo
--       every callsite at once.
--
-- The 13 gated RPC bodies below are byte-identical to their 0031/0032
-- definitions except for the single gate-check line. Signatures are
-- preserved so grants remain intact via create-or-replace.
--
-- One additional fix (bulk_apply_inventory_changes only): the outer
-- `exception when others` handler was swallowing the gate's raise and
-- returning {ok:false}. We re-raise `forbidden:*` errors so the gate
-- propagates correctly. Non-gate errors keep the rollback-and-report
-- behavior.
--
-- for the gating standard.
-- =============================================================================

-- (1) Function-level guarantee
create or replace function role_has_capability(p_user uuid, p_cap text)
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(
    (select coalesce(rc.granted, false)
       from users u
       join role_capabilities rc on rc.role = u.role
      where u.id = p_user and rc.capability = p_cap
      limit 1),
    false
  )
$$;

-- (2) Callsite-level standard: every body uses `is not true`.
-- Bodies are byte-identical to migrations 0031/0032 except for the single
-- gate-check line (and the bulk_apply re-raise fix noted above).

-- ---------------------------------------------------------------------------
-- 1. create_inventory_item (capability: inventory.create) — source 0031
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

-- ---------------------------------------------------------------------------
-- 2. apply_inventory_change_v2 (capability: inventory.adjust) — source 0031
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
  if role_has_capability(auth.uid(), 'inventory.adjust') is not true then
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

-- ---------------------------------------------------------------------------
-- 3. soft_remove_inventory_item (capability: inventory.soft_remove) — source 0031
-- ---------------------------------------------------------------------------
create or replace function soft_remove_inventory_item(p_item uuid, p_reason text default null)
returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid := current_organization_id();
begin
  if role_has_capability(auth.uid(), 'inventory.soft_remove') is not true then
    raise exception 'forbidden: capability';
  end if;
  update inventory_items
     set removed_at = now(), removed_by = auth.uid(), removed_reason = p_reason
   where id = p_item and organization_id = v_org and removed_at is null;
  if not found then
    raise exception 'forbidden: item not found in org or already removed';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 4. update_inventory_metadata (capability: inventory.adjust) — source 0032 (5-arg)
-- ---------------------------------------------------------------------------
create or replace function update_inventory_metadata(
  p_item          uuid,
  p_display_name  text default null,
  p_category      text default null,
  p_zone_id       uuid default null,
  p_reorder_point integer default null
) returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid := current_organization_id();
begin
  if role_has_capability(auth.uid(), 'inventory.adjust') is not true then
    raise exception 'forbidden: capability';
  end if;
  update inventory_items
     set display_name    = coalesce(p_display_name, display_name),
         category        = coalesce(p_category, category),
         zone_id         = coalesce(p_zone_id, zone_id),
         reorder_point   = coalesce(p_reorder_point, reorder_point),
         last_updated_at = now()
   where id = p_item and organization_id = v_org and removed_at is null;
  if not found then
    raise exception 'forbidden: item not found in org or removed';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 5. confirm_invoice_parse (capability: invoice.confirm) — source 0031
-- ---------------------------------------------------------------------------
create or replace function confirm_invoice_parse(p_invoice uuid, p_confirmed_lines jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := current_organization_id();
  v_line jsonb;
  v_item uuid;
  v_qty  integer;
begin
  if role_has_capability(auth.uid(), 'invoice.confirm') is not true then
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

-- ---------------------------------------------------------------------------
-- 6. accept_vision_detection (capability: vision.accept) — source 0031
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
  if role_has_capability(auth.uid(), 'vision.accept') is not true then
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

-- ---------------------------------------------------------------------------
-- 7. resolve_conflict (capability: conflict.resolve) — source 0031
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
  if role_has_capability(auth.uid(), 'conflict.resolve') is not true then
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

-- ---------------------------------------------------------------------------
-- 8. upsert_item_identifier (capability: inventory.adjust) — source 0031
-- ---------------------------------------------------------------------------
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
  if role_has_capability(auth.uid(), 'inventory.adjust') is not true then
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

-- ---------------------------------------------------------------------------
-- 9. confirm_reorder_threshold (capability: settings.write) — source 0031
-- ---------------------------------------------------------------------------
create or replace function confirm_reorder_threshold(p_proposal uuid, p_final integer)
returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid := current_organization_id(); v_item uuid;
begin
  if role_has_capability(auth.uid(), 'settings.write') is not true then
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

-- ---------------------------------------------------------------------------
-- 10. accept_recommendation (capability: recommendation.act) — source 0031
-- ---------------------------------------------------------------------------
create or replace function accept_recommendation(p_rec uuid, p_note text default null)
returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid := current_organization_id();
begin
  if role_has_capability(auth.uid(), 'recommendation.act') is not true then
    raise exception 'forbidden: capability';
  end if;
  update recommendations
     set status = 'accepted', accepted_at = now(), updated_at = now()
   where id = p_rec and organization_id = v_org and status = 'active';
  if not found then raise exception 'forbidden: rec not active or not in org'; end if;
end $$;

-- ---------------------------------------------------------------------------
-- 11. dismiss_recommendation (capability: recommendation.act) — source 0031
-- ---------------------------------------------------------------------------
create or replace function dismiss_recommendation(p_rec uuid, p_note text default null)
returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid := current_organization_id();
begin
  if role_has_capability(auth.uid(), 'recommendation.act') is not true then
    raise exception 'forbidden: capability';
  end if;
  update recommendations
     set status = 'dismissed', dismissed_at = now(), updated_at = now()
   where id = p_rec and organization_id = v_org and status in ('active','snoozed');
  if not found then raise exception 'forbidden: rec not in active/snoozed or not in org'; end if;
end $$;

-- ---------------------------------------------------------------------------
-- 12. snooze_recommendation (capability: recommendation.act) — source 0031
-- ---------------------------------------------------------------------------
create or replace function snooze_recommendation(p_rec uuid, p_until timestamptz)
returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid := current_organization_id();
begin
  if role_has_capability(auth.uid(), 'recommendation.act') is not true then
    raise exception 'forbidden: capability';
  end if;
  if p_until <= now() then raise exception 'invalid: until must be in the future'; end if;
  update recommendations
     set status = 'snoozed', snoozed_until = p_until, updated_at = now()
   where id = p_rec and organization_id = v_org and status = 'active';
  if not found then raise exception 'forbidden: rec not active or not in org'; end if;
end $$;

-- ---------------------------------------------------------------------------
-- 13. bulk_apply_inventory_changes (capability: inventory.adjust) — source 0031
--
-- Additional fix beyond the gate-check: the outer `exception when others`
-- handler was swallowing the gate's raise (and any other `forbidden:*`
-- error) and returning {ok:false}. Re-raise `forbidden:*` so callers see
-- the gate raise; keep rollback-and-report behavior for all other errors.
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
  if role_has_capability(auth.uid(), 'inventory.adjust') is not true then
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
  if SQLERRM like 'forbidden:%' then raise; end if;
  return jsonb_build_object('ok', false, 'rolledBack', true, 'attempted', v_i + 1, 'errors', v_errors);
end $$;
