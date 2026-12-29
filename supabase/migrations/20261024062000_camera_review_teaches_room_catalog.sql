-- PM-514, decided by Claude on 2026-10-22
-- (plan DECISIONS.md, PM-514 row): a name a person taught on a camera review
-- card reaches the next room-catalog reading of that label.
--
-- 1. apply_semantic_camera_result's room-catalog branch (20261023060000) took a
--    one-tap suggestion only from the model's own list choice. When the model
--    says the product is not on the room's list, the label is now looked up in
--    the organization's taught names (org_item_aliases). The suggestion is
--    filled only when those names lead to exactly one live row in the reading's
--    room and that row passes every check a model choice must pass (same
--    snapshot, unit, range, listed, no duplicate). It is stamped
--    catalog_suggestion.reason = 'alias_matched', a new value of the same
--    two-key stamp. A matched choice is never overridden, an 'uncertain' answer
--    is never filled (it may be the route demoting a matched choice,
--    room-product-recognition.ts, which the stored selection cannot tell from
--    the model's own doubt), an ambiguous name gives no suggestion, and a taught
--    name only ever suggests: it never reaches the counted automatic write,
--    under an accepted policy or autonomous mode (PM-497) alike. The body is
--    20261024010000's, preserving drift, new-product intake, policy stamps
--    and autonomy-halt checks. Review-saved keys remain review-only. Checks move into
--    camera_attribution.catalog_row_reason so a model choice and a taught name
--    pass the same ones, in the same order.
-- 2. camera_attribution.legacy_approve_items (20261009141116) learned the alias
--    but never saved the reading's camera-semantic-v1 key. A person's confirm
--    or naming of a semantic-v1 reading with a readable name and size now saves
--    it (source camera_review, on conflict do nothing), computed as the
--    automatic path computes it.
-- 3. Correction: when a person names a different item on a card whose
--    suggestion came from a taught name, the camera_review names (and
--    camera_review keys) for that label are repointed to the item the person
--    named, so a wrong teaching is never a permanent wrong one tap. Elsewhere a
--    label's first taught name still wins, as before.
-- 4. Nothing is learned from a placeholder ('Unidentified grab', 'unknown
--    item', 'product' and the like, camera_attribution.is_placeholder_label) or
--    from a reading whose event is unresolved_activity.
-- 5. public.camera_scorecard (20261023080000) embeds production-scorecard.md's
--    S3 queries, which now count the alias_matched stamp; it is regenerated from
--    the doc so the weekly runs and docs:audit's --check agree. Same signature,
--    grants and security invoker.
--
-- Live safety: function bodies plus three private helpers. No table, column,
-- grant or public signature changes, so generated types do not change. The
-- running web (f7261811) already treats a suggestion it cannot explain as a
-- plain suggestion: an unknown stamp reason reads as null, and a card with a
-- suggestion never asks the not-on-list question. No count is written by the
-- new branch. Mirrored by agent/scripts/reviewer_scorecard.py (gate G13
-- alias_matched) and fixtures/camera/catalog-gate-cases.json.
-- Reversal: restore apply_semantic_camera_result from 20261024010000,
-- camera_attribution.legacy_approve_items from 20261009141116 and
-- public.camera_scorecard from 20261023080000 (with the doc's S3 lists) in a
-- forward migration, then drop the three helpers. Names and keys already learned stay
-- valid rows and can be removed as fixtures/camera/production-monitoring.md says.
begin;
set local lock_timeout = '10s';

-- A label that names nothing: what an unidentified grab is filed under, and the
-- generic words a reader or a person may type when the product is unknown.
create function camera_attribution.is_placeholder_label(p_label text) returns boolean
language sql immutable set search_path = '' as $$
  select coalesce(pg_catalog.replace(public.camera_product_text(p_label),'_',' '),'') in (
    '', 'unidentified', 'unidentified grab', 'unidentified item', 'unidentified items',
    'unidentified product', 'unidentified shelf activity', 'unresolved activity',
    'action unknown', 'unknown', 'unknown item', 'unknown items', 'unknown product',
    'unknown products', 'item', 'items', 'product', 'products', 'thing', 'things',
    'object', 'objects', 'something', 'stuff', 'unlabeled', 'unlabelled', 'no label',
    'unreadable', 'none', 'n/a', 'null')
$$;
revoke all on function camera_attribution.is_placeholder_label(text)
  from public, anon, authenticated, service_role;

-- The checks a row must pass to become a reading's one-tap suggestion, each in
-- the replica's order (agent/scripts/reviewer_scorecard.py, rule room-unit-v1),
-- so the stamp names the first that fails. Every comparison fails closed on a
-- NULL. The caller has already matched the catalog snapshot; the outer gate
-- holds inventory still, and approval re-checks the row and count under its own
-- locks. Reads only.
create function camera_attribution.catalog_row_reason(p_organization_id uuid, p_room_id uuid,
  p_row uuid, p_package text, p_delta integer, p_counted_individual boolean, p_catalog jsonb)
returns text language plpgsql stable security definer set search_path = '' as $$
declare v_row_id uuid; v_row_canonical uuid; v_row_unit text; v_on_hand integer;
  v_canonical_unit text; v_unit_key text;
begin
  select ii.id, ii.canonical_item_id, ii.unit, ii.quantity_on_hand
    into v_row_id, v_row_canonical, v_row_unit, v_on_hand
    from public.inventory_items ii
    where ii.id=p_row
      and ii.organization_id=p_organization_id and ii.room_id=p_room_id
      and ii.removed_at is null;
  if v_row_id is null then
    return 'row_removed_or_other_room';                                         -- G12
  end if;
  select ci.unit_of_measure into v_canonical_unit
    from public.canonical_items ci where ci.id=v_row_canonical;
  if not found then
    return 'no_canonical';                                                      -- G7
  end if;
  -- The unit the row is counted in, and the one the model is shown
  -- (20261006130613:28): its room unit when set, else the shared product's.
  v_unit_key := camera_attribution.camera_unit_key(
    coalesce(nullif(pg_catalog.btrim(v_row_unit),''), v_canonical_unit));
  if v_unit_key is distinct from camera_attribution.camera_unit_key(p_package)
      and not (p_counted_individual and v_unit_key='each') then
    return 'unit_mismatch';                                                     -- G2
  elsif (v_on_hand::bigint+p_delta::bigint between 0 and 2147483647) is not true then
    return 'out_of_range';                                                      -- G8
  elsif not exists(select 1 from pg_catalog.jsonb_array_elements(p_catalog->'items') entry
      where entry->>'inventory_item_id'=v_row_id::text) then
    return 'not_in_catalog';                                                    -- G9
  elsif exists(select 1 from public.inventory_items other
      where other.organization_id=p_organization_id
        and other.room_id=p_room_id
        and other.canonical_item_id=v_row_canonical and other.removed_at is null
        and other.id<>v_row_id) then
    return 'duplicate_active_row';                                              -- G4
  end if;
  return 'survived';                                                            -- G1
end $$;
revoke all on function camera_attribution.catalog_row_reason(uuid,uuid,uuid,text,integer,boolean,jsonb)
  from public, anon, authenticated, service_role;

-- The room row this organization's taught names lead a label to: every name
-- whose text equals the label's, each followed through a merge redirect
-- (merges compress chains to one hop, 20260924163100), must name one product,
-- at least one of them taught by a review (a hand-entered name, which nothing
-- in the product writes today, never suggests on its own: review could not
-- correct it), and the room must hold exactly one live row of it. Otherwise none.
create function camera_attribution.taught_room_row(p_organization_id uuid, p_room_id uuid,
  p_label text) returns uuid
language plpgsql stable security definer set search_path = '' as $$
declare v_canonicals uuid[]; v_reviewed boolean; v_count integer; v_row uuid;
begin
  if camera_attribution.is_placeholder_label(p_label) then return null; end if;
  select pg_catalog.array_agg(distinct coalesce(rd.to_canonical_item_id, a.canonical_item_id)),
      coalesce(pg_catalog.bool_or(a.source='camera_review'), false)
    into v_canonicals, v_reviewed
    from public.org_item_aliases a
    left join public.canonical_redirects rd
      on rd.organization_id=a.organization_id and rd.from_canonical_item_id=a.canonical_item_id
    where a.organization_id=p_organization_id
      and public.camera_product_text(a.alias)=public.camera_product_text(p_label);
  if coalesce(pg_catalog.cardinality(v_canonicals),0)<>1 or not v_reviewed then return null; end if;
  select count(*), min(ii.id::text)::uuid into v_count, v_row
    from public.inventory_items ii
    where ii.organization_id=p_organization_id and ii.room_id=p_room_id
      and ii.canonical_item_id=v_canonicals[1] and ii.removed_at is null;
  return case when v_count=1 then v_row end;
end $$;
revoke all on function camera_attribution.taught_room_row(uuid,uuid,text)
  from public, anon, authenticated, service_role;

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
  v_drift_allowed boolean := false;
  v_drift boolean := false;
  v_taught boolean := false;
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
    if pg_catalog.jsonb_typeof(v_selection) = 'object'
      and (select count(*) from pg_catalog.jsonb_object_keys(v_selection)) = 4
      and v_selection ?& array['contract','snapshot_id','status','inventory_item_id']
      and v_selection->>'contract' = 'room-catalog-v1'
      and pg_catalog.jsonb_typeof(v_selection->'snapshot_id') = 'string'
      and v_selection->>'snapshot_id' ~ '^sha256:[a-f0-9]{64}$' then
      if v_selection->>'status' = 'matched'
        and pg_catalog.jsonb_typeof(v_selection->'inventory_item_id') = 'string'
        and v_selection->>'inventory_item_id' ~* '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$' then
        v_row_id := (v_selection->>'inventory_item_id')::uuid;
      -- PM-514: only a not_on_list answer is filled from a taught name (see the
      -- header), only for a label that names something, and never for counted
      -- evidence the database refuses.
      elsif v_selection->>'status' = 'not_on_list'
        and v_selection->'inventory_item_id' = 'null'::jsonb
        and v_result.summary->>'event_type' is distinct from 'unresolved_activity'
        and not camera_attribution.is_placeholder_label(v_product->>'name')
        and not (v_result.summary ? 'quantity_evidence' and v_quantity_valid is not true) then
        v_row_id := camera_attribution.taught_room_row(v_result.organization_id,
          v_result.source_room_id, v_label);
        v_taught := v_row_id is not null;
      end if;
      if v_row_id is not null then
        v_catalog := camera_attribution.room_product_catalog(v_result.organization_id,v_result.source_room_id);
        if v_catalog->>'snapshot_id' = v_selection->>'snapshot_id' and v_catalog->'truncated' = 'false'::jsonb then
          v_reason := camera_attribution.catalog_row_reason(v_result.organization_id,
            v_result.source_room_id, v_row_id, v_unit, v_delta,
            coalesce(v_quantity_valid and v_result.summary->'quantity_evidence'->>'kind'='individual', false),
            v_catalog);
          if v_reason = 'survived' then
            v_item := v_row_id;
            select ii.canonical_item_id, ii.unit, ci.unit_of_measure
              into v_row_canonical, v_row_unit, v_canonical_unit
              from public.inventory_items ii join public.canonical_items ci on ci.id=ii.canonical_item_id
              where ii.id=v_item;
          end if;
        else
          v_reason := 'snapshot_changed_or_truncated';                                -- G5/G6
        end if;
        -- A taught name that fails a check is still the model's not_on_list.
        if v_taught then
          v_reason := case when v_item is null then 'not_matched' else 'alias_matched' end;
        end if;
      end if;
    end if;
    -- The stamp records why the reading has or lacks a one-tap suggestion:
    -- survived, alias_matched (a taught name, PM-514), not_matched,
    -- snapshot_changed_or_truncated, or the first failing row check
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
    -- movement or later count holding it, and the final stock trigger. Drift
    -- (20261023193000) is the one exception, for takes under autonomous mode in a
    -- workspace drift is on for: see below.
    if v_result.summary ? 'quantity_evidence' and v_item is not null and not v_taught then
      if not v_quantity_valid then
        update public.inference_results set summary=summary || '{"review_reason":"semantic_evidence_invalid"}'::jsonb where id=p_result;
        return;
      end if;
      select value into v_auto from public.org_settings
        where organization_id=v_result.organization_id and key='vision.auto_apply_enabled' for share;
      select value into v_policy from public.org_settings
        where organization_id=v_result.organization_id and key='vision.semantic_accepted_policy' for share;
      if v_auto is distinct from 'true'::jsonb or camera_attribution.autonomy_halted() then return; end if;
      v_autonomous := v_policy->>'mode' is not distinct from 'autonomous';
      if not v_autonomous and (
        v_policy->>'model_id' is distinct from v_event->>'model_id'
        or v_policy->>'policy_id' is distinct from v_event->>'policy_id'
        or coalesce(v_policy->>'evaluation_receipt_sha256','') !~ '^[a-f0-9]{64}$'
        or v_policy->>'camera_id' is distinct from v_result.camera_id::text
        or v_policy->>'room_id' is distinct from v_result.source_room_id::text
        or v_policy->>'config_revision' is distinct from v_result.monitoring_config_revision) then return; end if;
      -- A bag, box, carton or packet read as one item on a row counted in each is far
      -- more often a sealed case than a unit: it waits for a person with its one-tap
      -- suggestion, never writing by itself (20261023193000).
      if v_result.summary->'quantity_evidence'->>'kind'='individual'
         and v_unit in ('bag','box','carton','packet')
         and camera_attribution.camera_unit_key(
               coalesce(nullif(pg_catalog.btrim(v_row_unit),''),v_canonical_unit))='each' then
        return;
      end if;
      -- Drift: a seen before count that differs from the record, or an unseen one
      -- for a single package, applies a take to the count as it stands (never the
      -- camera's after count) instead of waiting for a person, in a workspace drift
      -- is on for. Put-backs and put-aways still wait: see below.
      v_drift_allowed := v_autonomous and camera_attribution.drift_writes_enabled(v_result.organization_id);
      if v_result.summary->'quantity_evidence'->'before'='null'::jsonb then
        if not (v_drift_allowed and v_result.summary->'quantity_evidence'->>'packages_moved'='1') then
          update public.inference_results set summary=summary || '{"review_reason":"stock_count_unobserved"}'::jsonb where id=p_result;
          return;
        end if;
        v_drift := true;
      end if;
      v_stock_conflict:=camera_attribution.stock_order_conflict(p_result,v_item);
      if v_stock_conflict is not null then
        update public.inference_results set summary=summary || pg_catalog.jsonb_build_object(
          'review_reason',case when v_stock_conflict='earlier camera movement needs review'
            then 'earlier_movement_unresolved' else 'stock_changed_after_observation' end) where id=p_result;
        return;
      end if;
      select quantity_on_hand into v_on_hand from public.inventory_items where id=v_item for update;
      if not v_drift and v_on_hand is distinct from (v_result.summary->'quantity_evidence'->>'before')::integer then
        if not v_drift_allowed then
          update public.inference_results set summary=summary || '{"review_reason":"quantity_state_conflict"}'::jsonb where id=p_result;
          return;
        end if;
        v_drift := true;
      end if;
      -- Drift never lands on stock a person may already have recorded: any change
      -- made by hand since the camera last saw the item leaves it for a person.
      if v_drift and camera_attribution.recorded_change_near(p_result,v_item) then
        update public.inference_results set summary=summary || '{"review_reason":"possible_recorded_duplicate"}'::jsonb where id=p_result;
        return;
      end if;
      -- Stock arriving on the shelf may be stock a person already recorded, which the
      -- camera cannot tell apart: only a take drifts.
      if v_drift and v_event->>'direction' is distinct from 'taken' then
        update public.inference_results set summary=summary || pg_catalog.jsonb_build_object('review_reason',
          case when v_result.summary->'quantity_evidence'->'before'='null'::jsonb
            then 'stock_count_unobserved' else 'quantity_state_conflict' end) where id=p_result;
        return;
      end if;
      v_change:=public.apply_inventory_change(v_result.organization_id,v_item,v_delta,'camera',null::uuid,
        pg_catalog.jsonb_build_object('kind','counted_camera_verified','inference_result_id',p_result,
          'camera_id',v_result.camera_id,'quantity_basis','package_count','unit',v_unit,
          'model_id',v_event->>'model_id','policy_id',v_event->>'policy_id',
          'acceptance',case when v_drift then 'autonomous_drift' when v_autonomous then 'autonomous' else 'policy' end)::text,null::uuid);
      update public.inventory_changes set inference_result_id=p_result where id=v_change;
      update public.inference_results set status='approved',pending_deltas='[]'::jsonb,
        summary=(summary-'review_reason') || pg_catalog.jsonb_build_object('receipt',
          pg_catalog.jsonb_build_object('inventory_item_id',v_item,'canonical_item_id',v_row_canonical,'change_id',v_change,
            'acceptance',case when v_drift then 'autonomous_drift' when v_autonomous then 'autonomous' else 'policy' end)
          || case when v_drift then pg_catalog.jsonb_build_object('drift',pg_catalog.jsonb_build_object(
               'seen_before',v_result.summary->'quantity_evidence'->'before','recorded',v_on_hand))
             else '{}'::jsonb end),
        deltas=pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('inventory_item_id',v_item,
          'class_name',v_label,'quantity',v_delta,'quantity_basis','package_count','unit_name',v_unit)) where id=p_result;
    end if;
    -- Only a first processing can establish an unseen product. Retrying a held
    -- Review card after an opt-in never turns old observations into new stock.
    if v_item is null and not v_taught and v_result.summary ? 'quantity_evidence'
      and not (v_result.summary ? 'review_reason') and not (v_result.summary ? 'receipt') then
      perform camera_attribution.add_new_camera_product(p_result);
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
     or camera_attribution.autonomy_halted()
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

  select canonical_item_id, source='camera_review' into v_canonical, v_taught from public.item_identifiers
    where organization_id = v_result.organization_id and vendor_id is null
      and identifier_type = 'custom' and identifier_value = v_key;
  -- Keys newly saved by review are suggestions, not automatic identity authority.
  if v_taught is true then v_accepted := false; end if;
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

-- Reached only through public.approve_inference_result_items and try_apply, as
-- before; it keeps its camera_attribution name and gets no grant.
create or replace function camera_attribution.legacy_approve_items(
  p_result uuid,
  p_items jsonb
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_org uuid := public.current_organization_id();
  v_camera uuid;
  v_room uuid;
  v_status_existing text;
  v_pending jsonb;
  v_summary jsonb;
  v_d jsonb;
  v_original jsonb;
  v_item uuid;
  v_original_item uuid;
  v_qty integer;
  v_original_qty integer;
  v_source_index integer;
  v_seen_source_indexes integer[] := array[]::integer[];
  v_change uuid;
  v_class text;
  v_canonical uuid;
  v_product jsonb;
  v_key text;
  v_corrects boolean;
begin
  if public.role_has_capability(auth.uid(), 'vision.accept') is not true then
    raise exception 'forbidden: capability';
  end if;

  select ir.camera_id, ir.source_room_id, ir.status, ir.pending_deltas, ir.summary
    into v_camera, v_room, v_status_existing, v_pending, v_summary
    from public.inference_results ir
   where ir.id = p_result and ir.organization_id = v_org
   for update;
  if not found then raise exception 'forbidden: result not in org'; end if;
  if v_status_existing is distinct from 'needs_review' then
    raise exception 'conflict: result not awaiting review';
  end if;

  perform 1
    from public.cameras c
   where c.id = v_camera and c.organization_id = v_org
   for update;
  if not found then raise exception 'conflict: result source camera unavailable'; end if;

  select r.id
    into v_room
    from public.rooms r
   where r.organization_id = v_org
     and r.id = v_room
     and lower(r.name) not in ('unassigned', 'receiving')
   for update;
  if not found then raise exception 'conflict: result source room unavailable'; end if;

  if jsonb_typeof(coalesce(v_pending, '[]'::jsonb)) <> 'array'
     or p_items is null
     or jsonb_typeof(p_items) <> 'array' then
    raise exception 'invalid: approval items must be an array';
  end if;
  if jsonb_array_length(p_items) = 0 then
    raise exception 'invalid: approval must include at least one inventory change';
  end if;
  if jsonb_array_length(p_items) > 500 then
    raise exception 'invalid: approval has too many inventory changes';
  end if;

  for v_d in
    select value
      from jsonb_array_elements(p_items)
  loop
    if jsonb_typeof(v_d) <> 'object' then
      raise exception 'invalid: approval item must be an object';
    end if;

    begin
      v_source_index := case
        when not (v_d ? 'source_index') or jsonb_typeof(v_d->'source_index') = 'null'
          then null
        else nullif(v_d->>'source_index', '')::integer
      end;
      v_item := nullif(v_d->>'inventory_item_id', '')::uuid;
      v_qty := nullif(v_d->>'quantity', '')::integer;
    exception when others then
      raise exception
        'invalid: approval item requires a valid source index, inventory item, and quantity';
    end;

    if v_item is null
       or v_qty is null
       or v_qty = 0
       or abs(v_qty::bigint) > 1000000 then
      raise exception 'invalid: approval item requires a non-zero quantity';
    end if;

    if v_source_index is not null then
      if v_source_index < 0 or v_source_index > 499 then
        raise exception 'invalid: approval source index is out of range';
      end if;
      if v_source_index = any(v_seen_source_indexes) then
        raise exception 'invalid: each detected item may be edited at most once';
      end if;
      v_seen_source_indexes := array_append(v_seen_source_indexes, v_source_index);

      select pending.value
        into v_original
        from jsonb_array_elements(v_pending) pending(value)
       where nullif(pending.value->>'source_index', '')::integer = v_source_index;
      if not found then
        raise exception 'invalid: submitted edit does not match one pending detection';
      end if;

      begin
        v_original_item := nullif(v_original->>'inventory_item_id', '')::uuid;
        v_original_qty := nullif(v_original->>'quantity', '')::integer;
      exception when others then
        raise exception 'invalid: pending detection is malformed';
      end;
      if v_original_qty is null
         or v_original_qty = 0
         or sign(v_original_qty) is distinct from sign(v_qty) then
        raise exception 'invalid: approval cannot reverse the detected direction';
      end if;
      if v_original_item is not null and v_item is distinct from v_original_item then
        raise exception 'invalid: a resolved detection cannot be changed to another item';
      end if;
    end if;

    perform 1
      from public.inventory_items ii
     where ii.id = v_item
       and ii.organization_id = v_org
       and ii.room_id = v_room
       and ii.removed_at is null
     for update;
    if not found then raise exception 'forbidden: inventory item not in source room'; end if;
  end loop;

  if exists (
    select 1
      from jsonb_array_elements(p_items) entry(value)
     group by (entry.value->>'inventory_item_id')::uuid
    having min(sign((entry.value->>'quantity')::integer))
       <> max(sign((entry.value->>'quantity')::integer))
  ) then
    raise exception 'conflict: opposing changes for one inventory item';
  end if;

  if exists (
    select 1
      from jsonb_array_elements(p_items) entry(value)
      join public.inventory_items ii
        on ii.id = (entry.value->>'inventory_item_id')::uuid
     group by ii.id, ii.quantity_on_hand
    having ii.quantity_on_hand::bigint
      + sum((entry.value->>'quantity')::integer)::bigint < 0
  ) then
    raise exception 'conflict: removal exceeds quantity on hand';
  end if;

  for v_item, v_qty in
    select (entry.value->>'inventory_item_id')::uuid,
           sum((entry.value->>'quantity')::integer)::integer
      from jsonb_array_elements(p_items) entry(value)
     group by (entry.value->>'inventory_item_id')::uuid
     order by (entry.value->>'inventory_item_id')::uuid
  loop
    v_change := public.apply_inventory_change(
      v_org,
      v_item,
      v_qty,
      'camera',
      null::uuid,
      jsonb_build_object(
        'kind', 'vision_verified',
        'camera_id', v_camera,
        'room_id', v_room,
        'inference_result_id', p_result,
        'reviewer_edited', true
      )::text,
      auth.uid()
    );
    update public.inventory_changes
       set inference_result_id = p_result
     where id = v_change;
  end loop;

  -- What a person said about a retained detection teaches the next reading of
  -- it. A reviewer-added row has no model label to learn, so it is skipped, and
  -- nothing is learned from a grab nobody could name (PM-514): an unresolved
  -- event, or a placeholder label or product name.
  -- A semantic-v1 reading's identity key (computed exactly as
  -- apply_semantic_camera_result computes it) is saved for the item a person
  -- confirmed or named, when its name and size were read.
  v_product := case when v_summary->>'contract' = 'semantic-v1'
      and jsonb_typeof(v_summary->'semantic'->'product') = 'object'
      then v_summary->'semantic'->'product' end;
  if v_product is not null and (
      (select count(*) from jsonb_object_keys(v_product)) <> 5
      or not (v_product ?& array['name','brand','variant','size','package_type'])
      or exists (select 1 from jsonb_each(v_product) p where jsonb_typeof(p.value) <> 'string')
      or v_product->>'package_type' not in ('bag','bottle','box','can','carton','jar','packet','each')
      or public.camera_product_text(v_product->>'size') = '') then
    v_product := null;
  end if;
  if v_product is not null then
    v_key := 'camera-semantic-v1:' || pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
      pg_catalog.jsonb_build_array(public.camera_product_text(v_product->>'name'),
        public.camera_product_text(v_product->>'brand'),
        public.camera_product_text(v_product->>'variant'),
        public.camera_product_text(v_product->>'size'), v_product->>'package_type')::text,
      'UTF8')), 'hex');
  end if;
  for v_d in
    select value
      from jsonb_array_elements(p_items)
     where jsonb_typeof(value->'source_index') <> 'null'
       and coalesce(v_summary->>'event_type', '') <> 'unresolved_activity'
     order by value->>'source_index'
  loop
    v_source_index := nullif(v_d->>'source_index', '')::integer;
    v_item := nullif(v_d->>'inventory_item_id', '')::uuid;
    select pending.value
      into v_original
      from jsonb_array_elements(v_pending) pending(value)
     where nullif(pending.value->>'source_index', '')::integer = v_source_index;
    if nullif(v_original->>'inventory_item_id', '') is not null then
      continue;
    end if;
    v_class := nullif(btrim(v_original->>'class_name'), '');
    if v_class is null
       or camera_attribution.is_placeholder_label(v_class)
       or (v_summary->>'contract' = 'semantic-v1'
         and camera_attribution.is_placeholder_label(v_summary->'semantic'->'product'->>'name')) then
      continue;
    end if;
    select ii.canonical_item_id
      into v_canonical
      from public.inventory_items ii
     where ii.id = v_item and ii.organization_id = v_org;
    if v_canonical is null then
      continue;
    end if;
    -- The person named a different item than a taught name suggested: that
    -- teaching was wrong, so the names and keys a review taught for this label
    -- now lead to what the person named.
    v_corrects := v_summary->'catalog_suggestion'->>'reason' = 'alias_matched'
      and nullif(v_original->>'suggested_inventory_item_id', '') is not null
      and v_item::text is distinct from lower(v_original->>'suggested_inventory_item_id');
    if v_key is not null and v_source_index = 0 then
      if v_corrects then
        update public.item_identifiers
           set canonical_item_id = v_canonical, verified_at = now()
         where organization_id = v_org and vendor_id is null and identifier_type = 'custom'
           and identifier_value = v_key and source = 'camera_review'
           and canonical_item_id is distinct from v_canonical;
      end if;
      insert into public.item_identifiers (canonical_item_id, identifier_type, identifier_value,
        organization_id, source, verified_at)
        values (v_canonical, 'custom', v_key, v_org, 'camera_review', now())
        on conflict do nothing;
    end if;
    -- Confirming the suggested row in one tap teaches no name: nobody chose or
    -- named that item, and the first name taught for a label wins.
    if v_item::text = lower(v_original->>'suggested_inventory_item_id') then
      continue;
    end if;
    if v_corrects then
      update public.org_item_aliases
         set canonical_item_id = v_canonical, created_by = auth.uid(), created_at = now()
       where organization_id = v_org and source = 'camera_review'
         and public.camera_product_text(alias) = public.camera_product_text(v_class)
         and canonical_item_id is distinct from v_canonical;
    end if;
    -- Names are compared as camera text, as the lookup compares them: a label
    -- differing only in case or spacing is the same name, not a second one.
    insert into public.org_item_aliases
      (organization_id, canonical_item_id, alias, source, created_by)
    select v_org, v_canonical, v_class, 'camera_review', auth.uid()
     where not exists (select 1 from public.org_item_aliases a
       where a.organization_id = v_org
         and public.camera_product_text(a.alias) = public.camera_product_text(v_class))
    on conflict do nothing;
  end loop;

  update public.inference_results
     set status = 'approved',
         pending_deltas = null,
         reviewed_by = auth.uid(),
         reviewed_at = now()
   where id = p_result;
end;
$$;

revoke all on function camera_attribution.legacy_approve_items(uuid, jsonb)
  from public, anon, authenticated, service_role;

-- camera_scorecard embeds production-scorecard.md's S3 (and S3 by stamp), which now
-- name alias_matched among the stamp's reasons. Regenerated, unchanged otherwise,
-- with `node scripts/camera-scorecard-sql.mjs --print`; its --check reads the newest
-- definition. The grants and comment repeat 20261022110000's.
create or replace function public.camera_scorecard(
  p_query text,
  p_org uuid default null,
  p_from timestamptz default null,
  p_to timestamptz default null
)
returns jsonb
language plpgsql
stable
security invoker
set search_path = ''
as $scorecard$
-- Generated by scripts/camera-scorecard-sql.mjs from fixtures/camera/production-scorecard.md.
-- Do not edit here: change the doc, then ship the --print output in a new migration.
declare
  v_rows jsonb;
begin
  if p_query is null or p_query not in ('S0', 'S1', 'S2', 'S2_near_pairs', 'S3', 'S3_by_stamp', 'S4', 'S4_automatic_writes', 'S5', 'S7', 'S8', 'S8_taught_by') then
    raise exception 'invalid: unknown camera scorecard query %', coalesce(p_query, 'null')
      using errcode = '22023';
  end if;
  if p_query <> 'S5' and p_org is null then
    raise exception 'invalid: camera scorecard query % needs an organization', p_query
      using errcode = '22023';
  end if;
  if p_from is null or p_to is null or p_from >= p_to then
    raise exception 'invalid: camera scorecard query % needs a window that ends after it starts',
      p_query using errcode = '22023';
  end if;
  case p_query
    when 'S0' then
      select coalesce(jsonb_agg(to_jsonb(q)), '[]'::jsonb) into v_rows from (
        -- S0. Cameras per room, any status. Scope: the test org.
        with params as (
          select p_org as org
        )
        select c.room_id,
               count(*) as cameras,
               count(*) filter (where c.status = 'active') as active,
               count(*) filter (where c.status = 'paused') as paused,
               count(*) filter (where c.status = 'offline') as offline,
               count(*) filter (where c.status = 'discovered') as discovered,
               (c.room_id is not null and count(*) > 1) as cards_held_for_more_than_one_camera
        from public.cameras c
        join params p on c.organization_id = p.org
        group by c.room_id
        order by c.room_id nulls first
      ) q;
    when 'S1' then
      select coalesce(jsonb_agg(to_jsonb(q)), '[]'::jsonb) into v_rows from (
        -- S1. Time to review, and the age of open cards. Scope: the test org.
        with params as (
          select p_org as org,
                 p_from as from_ts,
                 p_to as to_ts
        ),
        waits as (
          select case when r.summary ->> 'review_resolution' = 'added_to_room' then 'added to the room'
                      when r.status = 'approved' then 'approved'
                      when r.status = 'rejected' then 'dismissed'
                      else 'other' end as state,
                 r.reviewed_at - r.created_at as waited
          from public.inference_results r
          join params p on r.organization_id = p.org
          where r.reviewed_by is not null
            and r.reviewed_at >= p.from_ts and r.reviewed_at < p.to_ts
          union all
          select 'open', now() - r.created_at
          from public.inference_results r
          join params p on r.organization_id = p.org
          where r.status = 'needs_review'
        )
        select state,
               case
                 when waited < interval '1 hour' then '1: under 1 h'
                 when waited < interval '4 hours' then '2: 1 to 4 h'
                 when waited < interval '1 day' then '3: 4 to 24 h'
                 when waited < interval '7 days' then '4: 1 to 7 days'
                 else '5: 7 days or more'
               end as wait,
               count(*) as cards
        from waits
        group by 1, 2
        order by 1, 2
      ) q;
    when 'S2' then
      select coalesce(jsonb_agg(to_jsonb(q)), '[]'::jsonb) into v_rows from (
        -- S2. Camera cards by contract, event type, review reason and status. Scope: the test org.
        with params as (
          select p_org as org,
                 p_from as from_ts,
                 p_to as to_ts
        ),
        labelled as (
          select
            case when r.summary ->> 'contract' in ('semantic-v1', 'text-v1') then r.summary ->> 'contract'
                 when r.summary ->> 'contract' is null then 'none'
                 else 'other' end as contract,
            ((r.summary -> 'catalog_selection') is not null) as room_catalog,
            case when r.summary ->> 'event_type' in ('product_change', 'shelf_change', 'unresolved_activity',
                                                     'no_change', 'rearranged', 'ambiguous_activity')
                   then r.summary ->> 'event_type'
                 when r.summary ->> 'event_type' is null then 'none'
                 else 'other' end as event_type,
            case when r.summary ->> 'review_reason' in (
                   'action_unknown', 'semantic_policy_not_accepted', 'semantic_evidence_invalid',
                   'product_identity_ambiguous', 'product_identity_unreviewed', 'product_size_unreadable',
                   'package_unit_incompatible', 'starting_stock_unknown', 'quantity_out_of_range',
                   'multiple_camera_coverage', 'camera_attribution_disabled', 'camera_observer_only')
                   then r.summary ->> 'review_reason'
                 when r.summary ->> 'review_reason' is null then 'none'
                 else 'other' end as review_reason,
            case when r.summary ->> 'review_resolution' = 'added_to_room' then 'added to the room'
                 when r.status in ('pending', 'needs_review', 'approved', 'rejected') then r.status
                 else 'other' end as status
          from public.inference_results r
          join params p on r.organization_id = p.org
          where r.created_at >= p.from_ts and r.created_at < p.to_ts
        )
        select l.contract, l.room_catalog, l.event_type, l.review_reason, l.status,
               count(*) as cards,
               round((count(*) / (extract(epoch from (p.to_ts - p.from_ts)) / 3600))::numeric, 3) as per_hour
        from labelled l
        cross join params p
        group by l.contract, l.room_catalog, l.event_type, l.review_reason, l.status, p.from_ts, p.to_ts
        order by cards desc
      ) q;
    when 'S2_near_pairs' then
      select coalesce(jsonb_agg(to_jsonb(q)), '[]'::jsonb) into v_rows from (
        -- S2, near pairs. Scope: the test org.
        with params as (
          select p_org as org,
                 p_from as from_ts,
                 p_to as to_ts,
                 interval '3 seconds' as gap
        ),
        decision_cards as (
          select r.id, r.camera_id, r.captured_at,
                 case when r.summary ->> 'event_type' = 'unresolved_activity' then 'question'
                      else 'movement' end as kind,
                 case when r.summary -> 'semantic' ->> 'direction' in ('added', 'taken')
                      then r.summary -> 'semantic' ->> 'direction'
                      else 'none' end as direction
          from public.inference_results r
          join params p on r.organization_id = p.org
          where r.created_at >= p.from_ts and r.created_at < p.to_ts
            and (r.summary ->> 'contract' = 'semantic-v1'
                 or r.summary ->> 'event_type' = 'unresolved_activity')
        )
        select case
                 when a.kind = 'question' and b.kind = 'question' then 'question + question'
                 when a.kind = 'question' or b.kind = 'question' then 'movement + question'
                 when a.direction = b.direction then 'movement + movement, same direction'
                 else 'movement + movement, opposite directions'
               end as pair,
               count(*) as near_pairs
        from decision_cards a
        join decision_cards b
          on b.camera_id = a.camera_id
         and (b.captured_at, b.id) > (a.captured_at, a.id)
         and b.captured_at - a.captured_at <= (select gap from params)
        group by 1
        order by 1
      ) q;
    when 'S3' then
      select coalesce(jsonb_agg(to_jsonb(q)), '[]'::jsonb) into v_rows from (
        -- S3. Catalog choices that became a one-tap suggestion, on cards awaiting review.
        -- Scope: the test org.
        with params as (
          select p_org as org
        ),
        labelled as (
          select
            case when r.summary -> 'catalog_selection' ->> 'status' in ('matched', 'not_on_list', 'uncertain')
                 then r.summary -> 'catalog_selection' ->> 'status'
                 else 'other' end as selection,
            ((r.pending_deltas -> 0 -> 'suggested_inventory_item_id') is not null) as suggestion_offered,
            case when r.summary -> 'catalog_suggestion' ->> 'reason' in
                   ('survived', 'not_matched', 'snapshot_changed_or_truncated', 'row_gate_failed',
                    'unit_mismatch', 'duplicate_active_row', 'out_of_range', 'no_canonical',
                    'not_in_catalog', 'row_removed_or_other_room', 'alias_matched')
                   then r.summary -> 'catalog_suggestion' ->> 'reason'
                 when (r.summary -> 'catalog_suggestion') is null then 'no stamp'
                 else 'other' end as stamp_reason,
            case when r.summary ->> 'review_reason' in (
                   'semantic_policy_not_accepted', 'semantic_evidence_invalid', 'multiple_camera_coverage',
                   'camera_attribution_disabled', 'camera_observer_only')
                   then r.summary ->> 'review_reason'
                 when r.summary ->> 'review_reason' is null then 'none'
                 else 'other' end as review_reason
          from public.inference_results r
          join params p on r.organization_id = p.org
          where r.status = 'needs_review'
            and (r.summary -> 'catalog_selection') is not null
        )
        select selection, suggestion_offered, stamp_reason, review_reason, count(*) as cards
        from labelled
        group by 1, 2, 3, 4
        order by 1, 2, 3, 4
      ) q;
    when 'S3_by_stamp' then
      select coalesce(jsonb_agg(to_jsonb(q)), '[]'::jsonb) into v_rows from (
        -- S3, every room-catalog card created in the window, by the gate's stamp (after PR-4).
        -- Scope: the test org.
        with params as (
          select p_org as org,
                 p_from as from_ts,
                 p_to as to_ts
        )
        select case when r.summary -> 'catalog_suggestion' ->> 'reason' in
                      ('survived', 'not_matched', 'snapshot_changed_or_truncated', 'row_gate_failed',
                    'unit_mismatch', 'duplicate_active_row', 'out_of_range', 'no_canonical',
                    'not_in_catalog', 'row_removed_or_other_room', 'alias_matched')
                      then r.summary -> 'catalog_suggestion' ->> 'reason'
                    when (r.summary -> 'catalog_suggestion') is null then 'no stamp'
                    else 'other' end as stamp_reason,
               case when r.summary ->> 'review_reason' in (
                      'semantic_policy_not_accepted', 'semantic_evidence_invalid', 'multiple_camera_coverage',
                      'camera_attribution_disabled', 'camera_observer_only')
                      then r.summary ->> 'review_reason'
                    when r.summary ->> 'review_reason' is null then 'none'
                    else 'other' end as review_reason,
               case when r.summary ->> 'review_resolution' = 'added_to_room' then 'added to the room'
                    when r.status in ('pending', 'needs_review', 'approved', 'rejected') then r.status
                    else 'other' end as status,
               count(*) as cards
        from public.inference_results r
        join params p on r.organization_id = p.org
        where r.created_at >= p.from_ts and r.created_at < p.to_ts
          and (r.summary -> 'catalog_selection') is not null
        group by 1, 2, 3
        order by 1, 2, 3
      ) q;
    when 'S4' then
      select coalesce(jsonb_agg(to_jsonb(q)), '[]'::jsonb) into v_rows from (
        -- S4. Decided camera cards. Scope: the test org; cards a person decided in the window.
        with params as (
          select p_org as org,
                 p_from as from_ts,
                 p_to as to_ts
        ),
        decided as (
          select r.id, r.status, r.reviewed_at,
                 r.summary ->> 'review_resolution' as resolution,
                 case when r.summary ->> 'contract' in ('semantic-v1', 'text-v1') then r.summary ->> 'contract'
                      else 'other' end as contract,
                 (r.summary ->> 'event_type' = 'unresolved_activity') as question,
                 case when jsonb_typeof(r.deltas -> 0 -> 'quantity') = 'number'
                      then (r.deltas -> 0 ->> 'quantity')::numeric end as proposed,
                 ((r.summary -> 'catalog_selection') is not null) as room_catalog,
                 ((r.summary -> 'catalog_suggestion') is not null) as stamped,
                 r.summary -> 'catalog_suggestion' ->> 'suggested_inventory_item_id' as suggested
          from public.inference_results r
          join params p on r.organization_id = p.org
          where r.reviewed_by is not null
            and r.reviewed_at >= p.from_ts and r.reviewed_at < p.to_ts
        ),
        applied as (
          select c.inference_result_id as id,
                 count(distinct c.inventory_item_id) as items,
                 min(c.inventory_item_id::text) as item,
                 sum(c.quantity_delta) as quantity
          from public.inventory_changes c
          join decided d on d.id = c.inference_result_id
          where c.undo_of_change_id is null
          group by c.inference_result_id
        ),
        undone as (
          select distinct c.inference_result_id as id
          from public.inventory_changes c
          join decided d on d.id = c.inference_result_id
          join public.inventory_changes u on u.undo_of_change_id = c.id
        ),
        recounted as (
          select distinct d.id
          from decided d
          join applied a on a.id = d.id and a.items = 1
          join public.inventory_changes x on x.inventory_item_id = a.item::uuid
          where x.source = 'manual'
            and x.created_at > d.reviewed_at
            and x.created_at <= d.reviewed_at + interval '7 days'
        )
        select d.contract,
               case
                 when d.resolution = 'added_to_room' then 'added to the room (count typed by the reviewer)'
                 when d.status = 'rejected' then 'dismissed'
                 when d.status <> 'approved' then 'other'
                 when a.id is null then 'approved, nothing changed'
                 when a.items > 1 then 'approved, items added by the reviewer'
                 when d.contract = 'other' then 'approved, legacy reading'
                 when d.question then 'named (question answered)'
                 when d.contract = 'text-v1' then 'named (no suggestion)'
                 when not d.stamped and d.room_catalog then 'item basis unknown before the stamp'
                 when not d.stamped then 'item basis unknown (no room catalog)'
                 when d.suggested is null then 'named (no suggestion)'
                 when d.suggested = a.item then 'item as suggested'
                 else 'item corrected'
               end as item_outcome,
               case
                 when d.status <> 'approved' or a.id is null then 'none'
                 when d.proposed is null or d.proposed = 0 then 'count named'
                 when a.quantity = d.proposed then 'count as proposed'
                 else 'count corrected'
               end as count_outcome,
               count(*) as cards,
               count(u.id) as undone,
               count(k.id) as manual_change_within_7_days
        from decided d
        left join applied a on a.id = d.id
        left join undone u on u.id = d.id
        left join recounted k on k.id = d.id
        group by 1, 2, 3
        order by 1, 2, 3
      ) q;
    when 'S4_automatic_writes' then
      select coalesce(jsonb_agg(to_jsonb(q)), '[]'::jsonb) into v_rows from (
        -- S4, automatic writes: camera changes with no reviewer. Must be 0. Scope: the test org.
        with params as (
          select p_org as org,
                 p_from as from_ts,
                 p_to as to_ts
        )
        select count(distinct c.inference_result_id) as cards,
               count(*) as changes
        from public.inventory_changes c
        join public.inference_results r on r.id = c.inference_result_id
        join params p on r.organization_id = p.org
        where r.reviewed_by is null
          and c.created_at >= p.from_ts and c.created_at < p.to_ts
      ) q;
    when 'S5' then
      select coalesce(jsonb_agg(to_jsonb(q)), '[]'::jsonb) into v_rows from (
        -- S5. Gemini camera reads and metered dollars per day. Scope: every org, totals only.
        with params as (
          select p_from as from_ts,
                 p_to as to_ts
        )
        select (l.occurred_at at time zone 'UTC')::date as day_utc,
               case when l.model ~ '^gemini-[a-z0-9.-]{1,40}$' then l.model else 'other' end as model,
               count(*) as reads,
               count(*) filter (where l.cost_micros is null) as unpriced_reads,
               round(coalesce(sum(l.cost_micros), 0) / 1000000.0, 6) as usd,
               coalesce(sum(l.input_tokens), 0) as input_tokens,
               coalesce(sum(l.output_tokens), 0) as output_tokens,
               count(distinct l.organization_id) as orgs
        from public.ai_call_log l
        cross join params p
        where l.provider = 'gemini'
          and l.kind = 'vision'
          and l.occurred_at >= p.from_ts and l.occurred_at < p.to_ts
        group by 1, 2
        order by 1, 2
      ) q;
    when 'S7' then
      select coalesce(jsonb_agg(to_jsonb(q)), '[]'::jsonb) into v_rows from (
        -- S7. Review pictures kept per card. Scope: the test org.
        with params as (
          select p_org as org,
                 p_from as from_ts,
                 p_to as to_ts
        )
        select case when r.summary ->> 'contract' in ('semantic-v1', 'text-v1') then r.summary ->> 'contract'
                    when r.summary ->> 'contract' is null then 'none'
                    else 'other' end as contract,
               case when r.status in ('pending', 'needs_review', 'approved', 'rejected') then r.status
                    else 'other' end as status,
               case when r.local_evidence_pairs <= 0 then '0'
                    when r.local_evidence_pairs = 1 then '1'
                    when r.local_evidence_pairs = 2 then '2'
                    else '3 or more' end as picture_pairs,
               (r.thumbnail_path is not null) as legacy_picture,
               (r.status = 'needs_review' and r.created_at < now() - interval '7 days') as open_past_seven_days,
               count(*) as cards
        from public.inference_results r
        join params p on r.organization_id = p.org
        where r.created_at >= p.from_ts and r.created_at < p.to_ts
        group by 1, 2, 3, 4, 5
        order by 1, 2, 3, 4, 5
      ) q;
    when 'S8' then
      select coalesce(jsonb_agg(to_jsonb(q)), '[]'::jsonb) into v_rows from (
        -- S8. Aliases learned from camera review, per week. Scope: the test org.
        with params as (
          select p_org as org,
                 p_from as from_ts,
                 p_to as to_ts
        )
        select (date_trunc('week', a.created_at at time zone 'UTC'))::date as week_utc,
               count(*) as aliases_written
        from public.org_item_aliases a
        join params p on a.organization_id = p.org
        where a.source = 'camera_review'
          and a.created_at >= p.from_ts and a.created_at < p.to_ts
        group by 1
        order by 1
      ) q;
    when 'S8_taught_by' then
      select coalesce(jsonb_agg(to_jsonb(q)), '[]'::jsonb) into v_rows from (
        -- S8, aliases by the approval that taught them. Scope: the test org. Approximate.
        with params as (
          select p_org as org,
                 p_from as from_ts,
                 p_to as to_ts
        ),
        taught as (
          select (date_trunc('week', a.created_at at time zone 'UTC'))::date as week_utc,
                 count(r.id) as approvals,
                 bool_or((r.summary -> 'catalog_suggestion') is not null) as stamped,
                 bool_or(s.canonical_item_id = a.canonical_item_id) as as_suggested
          from public.org_item_aliases a
          join params p on a.organization_id = p.org
          left join public.inference_results r
            on r.organization_id = a.organization_id
           and r.reviewed_by = a.created_by
           and r.reviewed_at = a.created_at
           and r.status = 'approved'
          left join public.inventory_items s
            on s.organization_id = r.organization_id
           and s.id::text = r.summary -> 'catalog_suggestion' ->> 'suggested_inventory_item_id'
          where a.source = 'camera_review'
            and a.created_at >= p.from_ts and a.created_at < p.to_ts
          group by a.id
        )
        select week_utc,
               case
                 when approvals <> 1 then 'unknown: no single approval'
                 when not stamped then 'unknown: no stamp'
                 when as_suggested then 'one-tap confirmation'
                 else 'chosen or named item'
               end as taught_by,
               count(*) as aliases_written
        from taught
        group by 1, 2
        order by 1, 2
      ) q;
  end case;
  -- Which SQL produced these rows: the migration that defines this function.
  return jsonb_build_object('sql_version', '20261024062000_camera_review_teaches_room_catalog', 'rows', v_rows);
end
$scorecard$;

revoke all on function public.camera_scorecard(text, uuid, timestamptz, timestamptz)
  from public, anon, authenticated;
grant execute on function public.camera_scorecard(text, uuid, timestamptz, timestamptz)
  to service_role;
comment on function public.camera_scorecard(text, uuid, timestamptz, timestamptz) is
  'Runs one documented count-only camera scorecard query (production-scorecard.md) and returns its rows as a jsonb array. Service role only.';

notify pgrst, 'reload schema';
commit;
