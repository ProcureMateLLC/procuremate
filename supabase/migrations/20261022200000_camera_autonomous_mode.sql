-- Approved on 2026-10-22 (16:31 EDT): autonomous mode (PM-497). "If they
-- can turn on autonomous mode, they shouldn't have to go through the review queue
-- to add it to their inventory. It should automatically add." This reverses the
-- morning's parking of PM-497 (WS1-D2); WS1-D2's safety rules stay: counted
-- readings only, strict order.
--
-- 1. public.set_camera_autonomous_mode(p_enabled boolean): the one switch. Owners
--    and managers only (settings.write plus is_owner_or_manager(), the tenant from
--    current_organization_id()). On writes vision.auto_apply_enabled = true and
--    vision.semantic_accepted_policy = {mode:'autonomous', accepted_by, accepted_at};
--    off writes vision.auto_apply_enabled = false and removes an autonomous record
--    (set_org_setting cannot write the policy key, so only this RPC turns the mode
--    on). Every change is audit-logged as org_settings_updated. No history is
--    erased: changes already written stay in Activity, undoable there.
-- 2. apply_semantic_camera_result: the counted branch also accepts autonomous mode.
--    The body is 20261013033052's with only that check changed and an
--    'acceptance' stamp on the ledger note and receipt. Everything else still
--    waits for review exactly as today: legacy and uncounted readings, an
--    unchecked count (no quantity_evidence), a reading whose product is not
--    matched to one live room item (never a new product or room row), an unread
--    direction, an unseen or mismatched before count, and a reading held by an
--    earlier movement or a later count. legacy_apply (20261011213141) still sends a
--    reading captured before an area redraw or a starting-stock count to review,
--    because the camera's current config revision includes the stock epoch; so
--    only readings under the current area and count can write, and nothing needs
--    re-accepting after a deploy or a redraw.
--
-- Legacy auto-apply: vision.auto_apply_enabled = true also lets the legacy core
-- (apply_inference_result_validated_core) auto-apply image-era rows with its old
-- confidence flags. Nothing produces such rows now: /api/agent/results writes only
-- semantic-v1 rows and text-v1 questions, and legacy_apply sends a text-v1 row
-- without a catalog version to review before the core; the stuck-result sweep never
-- re-gates a row older than 24 hours. The pgTAP file pins the text-v1 question.
--
-- Live safety: one function body and one new function; no table is rewritten and
-- no setting is changed for any org. The running web (main cddd10188) never calls
-- the new RPC, and with the switch off the gate behaves exactly as before.
-- Reversal: restore apply_semantic_camera_result from 20261013033052 in a forward
-- migration, then drop public.set_camera_autonomous_mode(boolean); turn the mode
-- off first for any org that has it on.
begin;
set local lock_timeout = '10s';

create or replace function public.apply_semantic_camera_result(p_result uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_result public.inference_results%rowtype;
  v_event jsonb;
  v_product jsonb;
  v_policy jsonb;
  v_auto jsonb;
  v_accepted boolean;
  v_key text;
  v_label text;
  v_name text;
  v_unit text;
  v_quantity integer;
  v_delta integer;
  v_canonical uuid;
  v_candidates uuid[];
  v_redirect uuid;
  v_seen uuid[] := array[]::uuid[];
  v_item uuid;
  v_count integer;
  v_on_hand integer;
  v_change uuid;
  v_selection jsonb;
  v_catalog jsonb;
  v_reason text := 'not_matched';
  v_row_id uuid;
  v_row_canonical uuid;
  v_row_unit text;
  v_canonical_unit text;
  v_quantity_valid boolean;
  v_stock_conflict text;
  v_autonomous boolean := false;
begin
  select * into strict v_result from public.inference_results where id = p_result for update;
  if v_result.status is distinct from 'pending' then return; end if;

  -- Every early return is a durable unresolved observation, never an approved
  -- empty event. Unexpected failures below propagate and roll back ALL writes.
  update public.inference_results set status = 'needs_review',
    pending_deltas = coalesce(deltas, '[]'::jsonb),
    summary = summary || '{"review_reason":"semantic_evidence_invalid"}'::jsonb
  where id = p_result;
  v_event := v_result.summary->'semantic';
  v_product := v_event->'product';
  if pg_catalog.jsonb_typeof(v_event) is distinct from 'object'
     or pg_catalog.jsonb_typeof(v_product) is distinct from 'object' then return; end if;
  if (select count(*) from pg_catalog.jsonb_object_keys(v_event)) <> 6
     or not (v_event ?& array['product','quantity','quantity_basis','direction','model_id','policy_id'])
     or (select count(*) from pg_catalog.jsonb_object_keys(v_product)) <> 5
     or not (v_product ?& array['name','brand','variant','size','package_type'])
     or exists (select 1 from pg_catalog.jsonb_each(v_product) p where pg_catalog.jsonb_typeof(p.value) <> 'string')
     or pg_catalog.length(v_product->>'name') not between 1 and 120
     or pg_catalog.length(v_product->>'brand') > 80
     or pg_catalog.length(v_product->>'variant') > 80
     or pg_catalog.length(v_product->>'size') > 40
     or public.camera_product_text(v_product->>'name') = ''
     or public.camera_product_text(v_product->>'name') = public.camera_product_text(v_product->>'brand')
     or v_product->>'package_type' not in ('bag','bottle','box','can','carton','jar','packet','each')
     or v_event->>'quantity_basis' is distinct from 'package_count'
     or coalesce(v_event->>'direction','') not in ('added','taken')
     or pg_catalog.jsonb_typeof(v_event->'quantity') is distinct from 'number'
     or (v_event->>'quantity') !~ '^[1-9][0-9]{0,6}$'
     or coalesce(v_event->>'model_id','') !~ '^sha256:[a-f0-9]{64}$'
     or coalesce(v_event->>'policy_id','') !~ '^sha256:[a-f0-9]{64}$' then return; end if;
  v_quantity := (v_event->>'quantity')::integer;
  if v_quantity > 1000000 then return; end if;
  v_delta := case v_event->>'direction' when 'taken' then -v_quantity else v_quantity end;

-- A constrained selection alone is a review suggestion, never automatic authority.
  -- Preserve the observed product/count and keep malformed, stale or unmatched
  -- choices answerable by a person without falling through to the legacy matcher.
  if v_result.summary ? 'catalog_selection' then
    v_selection := v_result.summary->'catalog_selection';
    v_quantity_valid := camera_attribution.valid_stock_quantity(v_result.summary);
    v_unit := v_product->>'package_type';
    v_label := pg_catalog.concat_ws(' ',
      nullif(pg_catalog.btrim(v_product->>'brand'), ''), pg_catalog.btrim(v_product->>'name'),
      nullif(pg_catalog.btrim(v_product->>'variant'), ''), nullif(pg_catalog.btrim(v_product->>'size'), ''));
    if pg_catalog.jsonb_typeof(v_selection) = 'object' then
      if (select count(*) from pg_catalog.jsonb_object_keys(v_selection)) = 4
        and v_selection ?& array['contract','snapshot_id','status','inventory_item_id']
        and v_selection->>'contract' = 'room-catalog-v1'
        and v_selection->>'status' = 'matched'
        and pg_catalog.jsonb_typeof(v_selection->'snapshot_id') = 'string'
        and v_selection->>'snapshot_id' ~ '^sha256:[a-f0-9]{64}$'
        and pg_catalog.jsonb_typeof(v_selection->'inventory_item_id') = 'string'
        and v_selection->>'inventory_item_id' ~* '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$' then
        v_catalog := camera_attribution.room_product_catalog(v_result.organization_id,v_result.source_room_id);
        if v_catalog->>'snapshot_id' = v_selection->>'snapshot_id' and v_catalog->'truncated' = 'false'::jsonb then
          -- Each check in the replica's order (agent/scripts/reviewer_scorecard.py,
          -- rule room-unit-v1), so the stamp names the first that fails. Every
          -- comparison fails closed on a NULL. The outer gate holds inventory still;
          -- approval later re-checks the selected row and count under its own locks.
          -- No catalog is written.
          select ii.id, ii.canonical_item_id, ii.unit, ii.quantity_on_hand
            into v_row_id, v_row_canonical, v_row_unit, v_on_hand
            from public.inventory_items ii
            where ii.id=(v_selection->>'inventory_item_id')::uuid
              and ii.organization_id=v_result.organization_id and ii.room_id=v_result.source_room_id
              and ii.removed_at is null;
          if v_row_id is null then
            v_reason := 'row_removed_or_other_room';                                  -- G12
          else
            select ci.unit_of_measure into v_canonical_unit
              from public.canonical_items ci where ci.id=v_row_canonical;
            if not found then
              v_reason := 'no_canonical';                                             -- G7
            -- The unit the row is counted in, and the one the model is shown
            -- (20261006130613:28): its room unit when set, else the shared product's.
            elsif camera_attribution.camera_unit_key(
                    coalesce(nullif(pg_catalog.btrim(v_row_unit),''), v_canonical_unit))
                  is distinct from camera_attribution.camera_unit_key(v_unit)
                  and not (v_quantity_valid and v_result.summary->'quantity_evidence'->>'kind'='individual'
                    and camera_attribution.camera_unit_key(coalesce(nullif(pg_catalog.btrim(v_row_unit),''),v_canonical_unit))='each') then
              v_reason := 'unit_mismatch';                                            -- G2
            elsif (v_on_hand::bigint+v_delta::bigint between 0 and 2147483647) is not true then
              v_reason := 'out_of_range';                                             -- G8
            elsif not exists(select 1 from pg_catalog.jsonb_array_elements(v_catalog->'items') entry
                where entry->>'inventory_item_id'=v_row_id::text) then
              v_reason := 'not_in_catalog';                                           -- G9
            elsif exists(select 1 from public.inventory_items other
                where other.organization_id=v_result.organization_id
                  and other.room_id=v_result.source_room_id
                  and other.canonical_item_id=v_row_canonical and other.removed_at is null
                  and other.id<>v_row_id) then
              v_reason := 'duplicate_active_row';                                     -- G4
            else
              v_item := v_row_id;
              v_reason := 'survived';                                                 -- G1
            end if;
          end if;
        else
          v_reason := 'snapshot_changed_or_truncated';                                -- G5/G6
        end if;
      end if;
    end if;
    -- The stamp records why the choice is or is not a one-tap suggestion: survived,
    -- not_matched, snapshot_changed_or_truncated, or the first failing row check
    -- (row_removed_or_other_room, no_canonical, unit_mismatch, out_of_range,
    -- not_in_catalog, duplicate_active_row). Results stamped before
    -- 20261012180000 carry one folded reason for every row check. A review
    -- decision clears pending_deltas but keeps summary, so it outlives it.
    update public.inference_results set
      pending_deltas=pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
        'source_index',0,'class_name',v_label,'quantity',v_delta,'quantity_basis','package_count','unit_name',v_unit)
        || case when v_item is null then '{}'::jsonb
          else pg_catalog.jsonb_build_object('suggested_inventory_item_id',v_item) end),
      summary=summary || '{"review_reason":"semantic_policy_not_accepted"}'::jsonb
        || pg_catalog.jsonb_build_object('catalog_suggestion',pg_catalog.jsonb_build_object(
          'suggested_inventory_item_id',v_item,'reason',v_reason))
      where id=p_result;
    -- Legacy replies remain review-only. A counted catalog reply writes on its
    -- own only while the org's switch is on, and then either under autonomous
    -- mode (PM-497: any counted reading matched to a live room item, whatever
    -- reader policy or area revision produced it) or under an accepted policy
    -- for its exact camera, room, area and reader. Every check after this one
    -- applies to both: a seen before count equal to the record, no earlier
    -- movement or later count holding it, and the final stock trigger.
    if v_result.summary ? 'quantity_evidence' and v_item is not null then
      if not v_quantity_valid then
        update public.inference_results set summary=summary || '{"review_reason":"semantic_evidence_invalid"}'::jsonb where id=p_result;
        return;
      end if;
      select value into v_auto from public.org_settings
        where organization_id=v_result.organization_id and key='vision.auto_apply_enabled' for share;
      select value into v_policy from public.org_settings
        where organization_id=v_result.organization_id and key='vision.semantic_accepted_policy' for share;
      if v_auto is distinct from 'true'::jsonb then return; end if;
      v_autonomous := v_policy->>'mode' is not distinct from 'autonomous';
      if not v_autonomous and (
        v_policy->>'model_id' is distinct from v_event->>'model_id'
        or v_policy->>'policy_id' is distinct from v_event->>'policy_id'
        or coalesce(v_policy->>'evaluation_receipt_sha256','') !~ '^[a-f0-9]{64}$'
        or v_policy->>'camera_id' is distinct from v_result.camera_id::text
        or v_policy->>'room_id' is distinct from v_result.source_room_id::text
        or v_policy->>'config_revision' is distinct from v_result.monitoring_config_revision) then return; end if;
      if v_result.summary->'quantity_evidence'->'before'='null'::jsonb then
        update public.inference_results set summary=summary || '{"review_reason":"stock_count_unobserved"}'::jsonb where id=p_result;
        return;
      end if;
      v_stock_conflict:=camera_attribution.stock_order_conflict(p_result,v_item);
      if v_stock_conflict is not null then
        update public.inference_results set summary=summary || pg_catalog.jsonb_build_object(
          'review_reason',case when v_stock_conflict='earlier camera movement needs review'
            then 'earlier_movement_unresolved' else 'stock_changed_after_observation' end) where id=p_result;
        return;
      end if;
      select quantity_on_hand into v_on_hand from public.inventory_items where id=v_item for update;
      if v_on_hand is distinct from (v_result.summary->'quantity_evidence'->>'before')::integer then
        update public.inference_results set summary=summary || '{"review_reason":"quantity_state_conflict"}'::jsonb where id=p_result;
        return;
      end if;
      v_change:=public.apply_inventory_change(v_result.organization_id,v_item,v_delta,'camera',null::uuid,
        pg_catalog.jsonb_build_object('kind','counted_camera_verified','inference_result_id',p_result,
          'camera_id',v_result.camera_id,'quantity_basis','package_count','unit',v_unit,
          'model_id',v_event->>'model_id','policy_id',v_event->>'policy_id',
          'acceptance',case when v_autonomous then 'autonomous' else 'policy' end)::text,null::uuid);
      update public.inventory_changes set inference_result_id=p_result where id=v_change;
      update public.inference_results set status='approved',pending_deltas='[]'::jsonb,
        summary=(summary-'review_reason') || pg_catalog.jsonb_build_object('receipt',
          pg_catalog.jsonb_build_object('inventory_item_id',v_item,'canonical_item_id',v_row_canonical,'change_id',v_change,
            'acceptance',case when v_autonomous then 'autonomous' else 'policy' end)),
        deltas=pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('inventory_item_id',v_item,
          'class_name',v_label,'quantity',v_delta,'quantity_basis','package_count','unit_name',v_unit)) where id=p_result;
    end if;
    return;
  end if;
  -- Lock policy rows: revocation or an opt-out racing this transaction cannot
  -- leave the writer using a stale opt-in. Missing/malformed values are OFF.
  -- The answer is read here, under these locks, and acted on only after the
  -- product lookup below: an unaccepted reading still needs its product named
  -- so a person can confirm it.
  select value into v_auto from public.org_settings
    where organization_id = v_result.organization_id and key = 'vision.auto_apply_enabled' for share;
  select value into v_policy from public.org_settings
    where organization_id = v_result.organization_id and key = 'vision.semantic_accepted_policy' for share;
  v_accepted := not (v_auto is distinct from 'true'::jsonb
     or v_policy->>'model_id' is distinct from v_event->>'model_id'
     or v_policy->>'policy_id' is distinct from v_event->>'policy_id'
     or coalesce(v_policy->>'evaluation_receipt_sha256','') !~ '^[a-f0-9]{64}$');

  -- The wrapper serializes inventory/catalog writers first. These additional
  -- short locks close identity/alias/redirect insert phantoms, while an established
  -- product is matched. No network work runs in this transaction.
  -- An unaccepted reading only reads the catalog and never writes it, so it
  -- takes none of them: its lookup is a suggestion the reviewer's approval
  -- re-checks against the room under its own locks.
  if v_accepted then
    lock table public.item_identifiers, public.org_item_aliases,
      public.canonical_redirects, public.canonical_items in share row exclusive mode;
  end if;
  v_unit := v_product->>'package_type';
  v_name := public.camera_product_text(v_product->>'name');
  v_label := pg_catalog.concat_ws(' ',
    nullif(pg_catalog.btrim(v_product->>'brand'), ''), pg_catalog.btrim(v_product->>'name'),
    nullif(pg_catalog.btrim(v_product->>'variant'), ''), nullif(pg_catalog.btrim(v_product->>'size'), ''));
  v_key := 'camera-semantic-v1:' || pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
    pg_catalog.jsonb_build_array(v_name, public.camera_product_text(v_product->>'brand'),
      public.camera_product_text(v_product->>'variant'), public.camera_product_text(v_product->>'size'), v_unit)::text,
    'UTF8')), 'hex');

  select canonical_item_id into v_canonical from public.item_identifiers
    where organization_id = v_result.organization_id and vendor_id is null
      and identifier_type = 'custom' and identifier_value = v_key;
  if v_canonical is null then
    -- Only this tenant's products/approved aliases participate. Never fuzzy
    -- merge packaging variants or borrow another customer's vocabulary.
    select array_agg(distinct candidate.id) into v_candidates from (
      select ii.canonical_item_id as id from public.inventory_items ii
        join public.canonical_items ci on ci.id = ii.canonical_item_id
        where ii.organization_id = v_result.organization_id and ii.removed_at is null
          and (public.camera_product_text(ii.display_name) = public.camera_product_text(v_label)
            or public.camera_product_text(ci.canonical_name) = public.camera_product_text(v_label))
      union
      select a.canonical_item_id from public.org_item_aliases a
        where a.organization_id = v_result.organization_id
          and public.camera_product_text(a.alias) = public.camera_product_text(v_label)
    ) candidate;
    if coalesce(pg_catalog.cardinality(v_candidates),0) > 1 then
      update public.inference_results set summary = summary || '{"review_reason":"product_identity_ambiguous"}'::jsonb where id = p_result;
      return;
    end if;
    v_canonical := v_candidates[1];
    if v_canonical is null and exists (
      select 1 from public.inventory_items ii join public.canonical_items ci on ci.id = ii.canonical_item_id
      where ii.organization_id = v_result.organization_id and ii.removed_at is null
        and (public.camera_product_text(ii.display_name) = v_name or public.camera_product_text(ci.canonical_name) = v_name)
      union all
      select 1 from public.org_item_aliases a where a.organization_id = v_result.organization_id
        and public.camera_product_text(a.alias) = v_name
    ) then
      update public.inference_results set summary = summary || '{"review_reason":"product_identity_ambiguous"}'::jsonb where id = p_result;
      return;
    end if;
  end if;

  -- Merges are tenant-scoped. Follow the full chain; a cycle or excessive chain
  -- cannot resurrect a removed product or silently select a different one.
  while v_canonical is not null loop
    if v_canonical = any(v_seen) or pg_catalog.cardinality(v_seen) >= 16 then return; end if;
    v_seen := pg_catalog.array_append(v_seen, v_canonical);
    select to_canonical_item_id into v_redirect from public.canonical_redirects
      where organization_id = v_result.organization_id and from_canonical_item_id = v_canonical;
    exit when v_redirect is null;
    v_canonical := v_redirect;
  end loop;

  -- Without an accepted policy the reading waits for a person, whatever the
  -- room's stock looks like. The unit, duplicate-row, removed-row,
  -- starting-stock and range checks below protect an automatic write; here a
  -- person decides, so none of them ends the reading. Its one proposal (source
  -- index 0, the measured signed package count) is what review confirms or
  -- corrects. The room's matching row is offered as the suggestion only when
  -- confirming it as-is would pass those same checks: one live row, the same
  -- counting unit, and a count that stays in range. Otherwise there is no
  -- suggestion and the person names the item. Either way the review writer
  -- re-checks the room and the stock on hand under its own locks, and nothing
  -- here writes to the catalog.
  if not v_accepted then
    -- More specific than waiting for a policy, and still answerable by a person.
    if v_canonical is null and public.camera_product_text(v_product->>'size') = '' then
      update public.inference_results set summary = summary || '{"review_reason":"product_size_unreadable"}'::jsonb where id = p_result;
      return;
    end if;
    if v_canonical is not null and exists (select 1 from public.canonical_items where id = v_canonical
      and camera_attribution.camera_unit_key(unit_of_measure) = camera_attribution.camera_unit_key(v_unit)) then
      select count(*), min(id::text)::uuid into v_count, v_item from public.inventory_items
        where organization_id = v_result.organization_id and room_id = v_result.source_room_id
          and canonical_item_id = v_canonical and removed_at is null;
      if v_count = 1 then
        -- No row lock: nothing here changes stock, and the wrapper's inventory
        -- table lock already holds the count still for this transaction.
        select quantity_on_hand into v_on_hand from public.inventory_items where id = v_item;
        if v_on_hand::bigint + v_delta::bigint not between 0 and 2147483647 then v_item := null; end if;
      else
        v_item := null;
      end if;
    end if;
    update public.inference_results set
      pending_deltas = pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
          'source_index',0,'class_name',v_label,'quantity',v_delta,
          'quantity_basis','package_count','unit_name',v_unit)
        || case when v_item is null then '{}'::jsonb
             else pg_catalog.jsonb_build_object('suggested_inventory_item_id',v_item) end),
      summary = summary || '{"review_reason":"semantic_policy_not_accepted"}'::jsonb
    where id = p_result;
    return;
  end if;

  if v_canonical is not null then
    if not exists (select 1 from public.canonical_items where id = v_canonical
      and public.camera_product_text(unit_of_measure) = v_unit) then
      update public.inference_results set summary = summary || '{"review_reason":"package_unit_incompatible"}'::jsonb where id = p_result;
      return;
    end if;
    select count(*), min(id::text)::uuid into v_count, v_item from public.inventory_items
      where organization_id = v_result.organization_id and room_id = v_result.source_room_id
        and canonical_item_id = v_canonical and removed_at is null;
    if v_count > 1 then return; end if;
    -- Explicitly removed stock is an administrator decision, not a proven miss.
    if v_item is null and exists (select 1 from public.inventory_items
      where organization_id = v_result.organization_id and room_id = v_result.source_room_id
        and canonical_item_id = v_canonical and removed_at is not null) then return; end if;
  end if;
  if v_delta < 0 and v_item is null then
    update public.inference_results set summary = summary || '{"review_reason":"starting_stock_unknown"}'::jsonb where id = p_result;
    return;
  end if;
  if v_item is not null then
    select quantity_on_hand into v_on_hand from public.inventory_items where id = v_item for update;
    if v_on_hand::bigint + v_delta::bigint not between 0 and 2147483647 then
      update public.inference_results set summary = summary || '{"review_reason":"quantity_out_of_range"}'::jsonb where id = p_result;
      return;
    end if;
  end if;

  -- A reading with no size may recognise a product this organization already
  -- stocks; it may never mint one. Without a size two packagings of one product
  -- would become a single new catalog entry.
  if v_canonical is null and public.camera_product_text(v_product->>'size') = '' then
    update public.inference_results set summary = summary || '{"review_reason":"product_size_unreadable"}'::jsonb where id = p_result;
    return;
  end if;

  -- Recognizing a label does not establish a new product or room stock row.
  -- Even an accepted policy needs a person to identify an unseen addition.
  if v_item is null then
    update public.inference_results set
      pending_deltas = pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
        'source_index',0,'class_name',v_label,'quantity',v_delta,
        'quantity_basis','package_count','unit_name',v_unit)),
      summary = summary || '{"review_reason":"product_identity_unreviewed"}'::jsonb
      where id = p_result;
    return;
  end if;

  -- Legacy accepted readers also park obsolete/out-of-order observations before
  -- the final trigger would refuse them, preserving a review instead of an ingest error.
  v_stock_conflict:=camera_attribution.stock_order_conflict(p_result,v_item);
  if v_stock_conflict is not null then
    update public.inference_results set summary=summary || pg_catalog.jsonb_build_object(
      'review_reason',case when v_stock_conflict='earlier camera movement needs review'
        then 'earlier_movement_unresolved' else 'stock_changed_after_observation' end) where id=p_result;
    return;
  end if;

  -- Only an already established product in this room can reach the ledger.
  insert into public.item_identifiers (canonical_item_id, identifier_type, identifier_value,
    organization_id, source, verified_at)
    values (v_canonical, 'custom', v_key, v_result.organization_id, 'camera_semantic_v1', now())
    on conflict do nothing;

  v_change := public.apply_inventory_change(v_result.organization_id, v_item, v_delta,
    'camera', null::uuid, pg_catalog.jsonb_build_object('kind','semantic_camera_verified',
      'inference_result_id',p_result,'camera_id',v_result.camera_id,'quantity_basis','package_count',
      'unit',v_unit,'model_id',v_event->>'model_id','policy_id',v_event->>'policy_id')::text, null::uuid);
  update public.inventory_changes set inference_result_id = p_result where id = v_change;
  update public.inference_results set status = 'approved', pending_deltas = '[]'::jsonb,
    summary = (summary - 'review_reason') || pg_catalog.jsonb_build_object('receipt',
      pg_catalog.jsonb_build_object('inventory_item_id',v_item,'canonical_item_id',v_canonical,'change_id',v_change)),
    deltas = pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('inventory_item_id',v_item,
      'class_name',v_label,'quantity',v_delta,'quantity_basis','package_count','unit_name',v_unit))
    where id = p_result;
end;
$$;
revoke all on function public.apply_semantic_camera_result(uuid)
  from public, anon, authenticated, service_role;

-- The one switch for autonomous mode. The gate reads both settings FOR SHARE, so
-- locking them here orders a change against a gate already deciding.
create function public.set_camera_autonomous_mode(p_enabled boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_org uuid := public.current_organization_id();
  v_user uuid := auth.uid();
  v_now timestamptz := now();
begin
  if v_org is null or v_user is null
    or public.role_has_capability(v_user,'settings.write') is not true
    or public.is_owner_or_manager() is not true then
    raise exception 'forbidden: capability';
  end if;
  if p_enabled is null then raise exception 'invalid: autonomous mode must be on or off'; end if;
  perform 1 from public.org_settings where organization_id=v_org
    and key in ('vision.auto_apply_enabled','vision.semantic_accepted_policy') order by key for update;
  if p_enabled then
    insert into public.org_settings(organization_id,key,value,updated_at,updated_by)
      values (v_org,'vision.semantic_accepted_policy',
        pg_catalog.jsonb_build_object('mode','autonomous','accepted_by',v_user,'accepted_at',v_now),v_now,v_user)
      on conflict (organization_id,key) do update
        set value=excluded.value,updated_at=excluded.updated_at,updated_by=excluded.updated_by;
  else
    delete from public.org_settings where organization_id=v_org
      and key='vision.semantic_accepted_policy' and value->>'mode'='autonomous';
  end if;
  insert into public.org_settings(organization_id,key,value,updated_at,updated_by)
    values (v_org,'vision.auto_apply_enabled',pg_catalog.to_jsonb(p_enabled),v_now,v_user)
    on conflict (organization_id,key) do update
      set value=excluded.value,updated_at=excluded.updated_at,updated_by=excluded.updated_by;
  perform public.audit_log_write(v_org,v_user,null,'org_settings_updated'::public.audit_action_t,
    'org_setting','vision.camera_autonomous_mode',pg_catalog.jsonb_build_object('enabled',p_enabled));
  return pg_catalog.jsonb_build_object('enabled',p_enabled,'changed_at',v_now);
end $$;
revoke all on function public.set_camera_autonomous_mode(boolean) from public,anon;
grant execute on function public.set_camera_autonomous_mode(boolean) to authenticated;

notify pgrst, 'reload schema';
commit;
