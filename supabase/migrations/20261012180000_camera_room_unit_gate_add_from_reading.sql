-- Camera review: the suggestion gate reads the room item's own unit and names the
-- check that failed (CAT-1), and a person can add the product a reading saw to the
-- reading's room in one step (CAT-2, CAT-3). Approved on 2026-10-12.
--
-- 1. public.apply_semantic_camera_result, restored from 20261011160123:8-314 with
--    two changes, both inside the room-catalog branch:
--    - The chosen row's unit is the unit it is counted in: its room unit when that
--      is set (btrim of spaces), else the shared canonical unit. That is exactly the
--      unit_name the model is shown (20261006130613:28). Before, the canonical unit
--      had to key equal to the reading's package and a room unit had to agree with
--      the canonical one, so an org that set its room unit to the package word could
--      never get a one-tap: canonical items are shared per vertical across orgs, and
--      the room unit is each org's only unit knob. Units are still keyed through
--      camera_attribution.camera_unit_key, so each never matches a package word
--      (D3(b)), and a row with no unit at all stays stripped. The canonical join
--      (no_canonical), the range, catalog membership, duplicate-row and
--      snapshot/truncation checks are unchanged.
--    - summary.catalog_suggestion.reason names the first check that failed, in the
--      order agent/scripts/reviewer_scorecard.py replays them (rule room-unit-v1),
--      so a production count maps 1:1 to a gate code: row_removed_or_other_room
--      (G12), no_canonical (G7), unit_mismatch (G2), out_of_range (G8),
--      not_in_catalog (G9), duplicate_active_row (G4), beside the unchanged
--      survived, not_matched and snapshot_changed_or_truncated. Results stamped
--      before this migration keep the folded reason row_gate_failed.
--    Every line from "Lock policy rows" to the end of the function is byte-identical
--    to 20261011160123: the accepted-policy branch (D3c) and the unaccepted,
--    non-catalog suggestion are untouched (agent/tests/test_reviewer_scorecard.py
--    pins that).
--
-- 2. public.add_camera_reading_to_room(result, canonical, name, count): a person
--    adds the product a camera reading saw to that reading's room with the count on
--    the shelf now, and the reading closes without its change. One transaction:
--    the room row is created through create_inventory_item (a manual, user-stated
--    count) and its unit set through update_inventory_metadata (the camera's package
--    word), then the reading closes as 'rejected' with summary.review_resolution =
--    'added_to_room' and the new row's id. Not 'approved': the stock-epoch trigger
--    (20260908180519:1178-1192) refuses an approval in a room whose starting stock
--    moved, and the camera's change is in fact not applied. No camera change, no
--    alias (D23 stays a pick-only lesson). It never merges into a row already on the
--    room's list: that row's count would take the person's shelf count as a delta.
--    The reading's own needs_review -> rejected transition, checked under its row
--    lock, is the retry guard; a lost-response retry by the same person returns the
--    first answer. A caller refused for who they are, or for the reading they name,
--    is refused before the inventory table lock (the 20261011213141 rationale).
--
-- Not covered, on purpose: a reading the accepted-policy branch filed as
-- starting_stock_unknown (a take of a product with no room row) is refused by
-- require_reviewable and so cannot be added here. No organization has an accepted
-- policy today.
--
-- Live safety: function bodies and one new function; no table is rewritten and
-- nothing is backfilled. The web still deployed neither reads the stamp nor calls
-- the new function, so it is unaffected while Vercel finishes deploying.
-- Generated types: one new Functions entry, add_camera_reading_to_room.
--
-- Reversal, in two pull requests (docs/database.md rule 5, CLAUDE.md "Deploy"):
-- first a forward migration that restores public.apply_semantic_camera_result from
-- 20261011160123:8-314, shipped with the web change that stops calling
-- add_camera_reading_to_room; then, in a later pull request,
-- drop function public.add_camera_reading_to_room(uuid,uuid,text,integer).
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

  -- A constrained selection is a review suggestion, never automatic authority.
  -- Preserve the observed product/count and keep malformed, stale or unmatched
  -- choices answerable by a person without falling through to the legacy matcher.
  if v_result.summary ? 'catalog_selection' then
    v_selection := v_result.summary->'catalog_selection';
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
                  is distinct from camera_attribution.camera_unit_key(v_unit) then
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

-- A person adds the product a camera reading saw to the reading's room, with the
-- count on the shelf now; the reading closes without its change. Called by
-- POST /api/inference-results/[id]/add-to-room through the person's own session:
-- auth.uid() is the reviewer. The order is load-bearing: a caller refused for who
-- they are, or for the reading they name, is refused before the inventory table
-- lock, and the lock order is the review writers' (result row, inventory, camera,
-- room).
create function public.add_camera_reading_to_room(
  p_result uuid,
  p_canonical_item_id uuid,
  p_display_name text,
  p_quantity integer
) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_org uuid;
  v_status text;
  v_reviewed_by uuid;
  v_summary jsonb;
  v_camera uuid;
  v_room uuid;
  v_pending jsonb;
  v_package text;
  v_canonical uuid;
  v_redirect uuid;
  v_seen uuid[] := array[]::uuid[];
  v_existing uuid;
  v_item uuid;
begin
  -- Arguments, before anything is read. The count is the shelf count now, bounded
  -- like every camera quantity (apps/web/lib/agent/limits.ts).
  if p_canonical_item_id is null then
    raise exception 'invalid: product is required';
  end if;
  if p_display_name is null or public.camera_product_text(p_display_name) = ''
     or pg_catalog.length(pg_catalog.btrim(p_display_name)) not between 1 and 200 then
    raise exception 'invalid: name must be 1 to 200 characters';
  end if;
  if p_quantity is null or p_quantity not between 0 and 1000000 then
    raise exception 'invalid: count must be between 0 and 1000000';
  end if;

  v_org := public.current_organization_id();
  if public.role_has_capability(auth.uid(), 'vision.accept') is not true then
    raise exception 'forbidden: capability';
  end if;

  -- The lost-response retry of this person's own add: answer it, write nothing.
  -- A NULL organization matches no row.
  select ir.status, ir.reviewed_by, ir.summary into v_status, v_reviewed_by, v_summary
    from public.inference_results ir where ir.id = p_result and ir.organization_id = v_org;
  if v_status = 'rejected' and v_summary->>'review_resolution' = 'added_to_room'
     and v_reviewed_by = auth.uid() then
    return (v_summary->>'added_inventory_item_id')::uuid;
  end if;

  -- The review writers' own checks and messages (20261011213141): no current
  -- organization, another organization's or an unknown reading, or a decided one.
  perform camera_attribution.require_review_access(p_result);
  -- The writers below check these under the lock; ask first.
  if public.role_has_capability(auth.uid(), 'inventory.create') is not true
     or public.role_has_capability(auth.uid(), 'inventory.adjust') is not true then
    raise exception 'forbidden: capability';
  end if;
  -- Row-locks the reading and refuses one that needs setup or a stock check.
  perform camera_attribution.require_reviewable(p_result);

  -- The locked reading: still waiting, and one unresolved camera product reading.
  -- Every test fails closed on a NULL.
  select ir.status, ir.camera_id, ir.source_room_id, ir.summary, ir.pending_deltas
    into v_status, v_camera, v_room, v_summary, v_pending
    from public.inference_results ir
   where ir.id = p_result and ir.organization_id = v_org
   for update;
  if not found then
    raise exception 'forbidden: result not in org';
  end if;
  if v_status is distinct from 'needs_review' then
    raise exception 'conflict: result not awaiting review';
  end if;
  v_package := v_summary->'semantic'->'product'->>'package_type';
  if v_camera is null
     or v_summary->>'contract' is distinct from 'semantic-v1'
     or pg_catalog.jsonb_typeof(v_pending) is distinct from 'array'
     or (case when pg_catalog.jsonb_typeof(v_pending) = 'array'
           then pg_catalog.jsonb_array_length(v_pending) end) is distinct from 1
     or pg_catalog.jsonb_typeof(v_pending->0) is distinct from 'object'
     or coalesce(pg_catalog.jsonb_typeof(v_pending->0->'inventory_item_id'), 'null') <> 'null'
     or v_package is null
     or v_package not in ('bag','bottle','box','can','carton','jar','packet','each') then
    raise exception 'invalid: only a camera product reading can be added to the room';
  end if;

  -- Inventory before camera and room, as every review writer locks, bounded as
  -- the review wrappers bound it.
  set local lock_timeout = '5s';
  lock table public.inventory_items, public.item_appearances in share row exclusive mode;
  perform 1 from public.cameras c
   where c.id = v_camera and c.organization_id = v_org
   for update;
  if not found then
    raise exception 'conflict: result source camera unavailable';
  end if;
  select r.id into v_room from public.rooms r
   where r.id = v_room and r.organization_id = v_org
     and pg_catalog.lower(r.name) not in ('unassigned', 'receiving')
   for update;
  if not found then
    raise exception 'conflict: result source room unavailable';
  end if;

  -- The product, through this organization's merge redirects to the end of the
  -- chain, so create_inventory_item below follows none of its own.
  v_canonical := p_canonical_item_id;
  loop
    if v_canonical = any(v_seen) or pg_catalog.cardinality(v_seen) >= 16 then
      raise exception 'invalid: product not found';
    end if;
    v_seen := pg_catalog.array_append(v_seen, v_canonical);
    select cr.to_canonical_item_id into v_redirect from public.canonical_redirects cr
     where cr.organization_id = v_org and cr.from_canonical_item_id = v_canonical;
    exit when v_redirect is null;
    v_canonical := v_redirect;
  end loop;
  if not exists (select 1 from public.canonical_items ci where ci.id = v_canonical) then
    raise exception 'invalid: product not found';
  end if;

  -- Never merge: create_inventory_item would add the shelf count to that row's
  -- count. The table lock makes this check and the insert one step; the unique
  -- partial index inventory_items_org_canonical_room_uidx is the backstop. The
  -- existing row's id travels in the error's detail.
  select ii.id into v_existing from public.inventory_items ii
   where ii.organization_id = v_org and ii.room_id = v_room
     and ii.canonical_item_id = v_canonical and ii.removed_at is null
   order by ii.created_at, ii.id
   limit 1;
  if v_existing is not null then
    raise exception 'conflict: product already on room list' using detail = v_existing::text;
  end if;

  v_item := public.create_inventory_item(v_canonical, pg_catalog.btrim(p_display_name), p_quantity,
    'manual'::public.inventory_change_source_t, null::uuid, v_room);
  -- The never-merge rule holds even if the writer's own lookup changes: the row it
  -- returned is a new row of this product in this room holding exactly the count.
  if not exists (select 1 from public.inventory_items ii
      where ii.id = v_item and ii.organization_id = v_org and ii.room_id = v_room
        and ii.canonical_item_id = v_canonical and ii.removed_at is null
        and ii.quantity_on_hand = p_quantity) then
    raise exception 'conflict: product already on room list' using detail = v_item::text;
  end if;
  perform public.update_inventory_metadata(p_item => v_item, p_unit => v_package);

  update public.inference_results
     set status = 'rejected', pending_deltas = null,
         reviewed_by = auth.uid(), reviewed_at = pg_catalog.now(),
         summary = summary || pg_catalog.jsonb_build_object(
           'review_resolution', 'added_to_room', 'added_inventory_item_id', v_item)
   where id = p_result;
  return v_item;
end $$;
revoke all on function public.add_camera_reading_to_room(uuid,uuid,text,integer)
  from public, anon, authenticated, service_role;
grant execute on function public.add_camera_reading_to_room(uuid,uuid,text,integer) to authenticated;
comment on function public.add_camera_reading_to_room(uuid,uuid,text,integer) is
  'A person adds the product a camera reading saw to the reading''s room with the count on the shelf now, and the reading closes as rejected with summary.review_resolution = added_to_room. The camera''s change is never applied, nothing merges into a row already on the list, and no alias is learned. vision.accept, inventory.create and inventory.adjust, checked before the inventory lock.';

notify pgrst, 'reload schema';
commit;
