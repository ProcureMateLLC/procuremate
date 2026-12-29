-- Autonomous mode, part A3 (PM-497 readiness, workstream WS-A): guarded drift.
-- the team approved building A3 and A4 on 2026-10-23 (08:17 EDT to the coordinator,
-- and in the A3 session at 08:29 EDT): "Yes, build A3 and A4".
--
-- Real shelves rarely match the record: the camera counts only the watched shelf,
-- so its before count often differs from the room's count, or it could not see
-- one. Until now every such counted reading waited for a person, even under
-- autonomous mode. Four changes:
--
-- 1. Drift for takes, per workspace, shipped dark. camera_attribution.autonomy_drift
--    holds the workspaces drift is on for (organization_ids; empty, so off for
--    everyone). For such a workspace under autonomous mode, a counted TAKE matched to
--    a live room item whose seen before count differs from the record, or whose
--    before count is unseen and moved a single package, is applied: the camera's
--    change is subtracted from the count as it stands. The count is never set to
--    the camera's after count. A put-back or put-away whose before count differs
--    still waits for a person, as before: stock that arrives on the shelf may be
--    stock a person already recorded (a check-in, a quick adjust), which the camera
--    cannot tell apart. The ledger note and receipt say acceptance
--    'autonomous_drift', and the receipt keeps the camera's seen before count beside
--    the record it changed (receipt.drift), which the web shows as "Count may be
--    off". Every other gate still applies: the halt, an earlier waiting reading, a
--    later count, the range check and the final trigger. An exact accepted policy
--    never drifts. Only the team adds a workspace, by explicit approval, as the database
--    owner; agent sessions never do. Every change
--    to the row is stamped with when and by whom.
-- 2. possible_recorded_duplicate. A reading drift would apply waits for a person
--    instead whenever a person changed the item by hand (any change with no camera
--    reading behind it: a delivery, a move, a use, a manual adjust or count, an
--    Undo, an add that merged into it) after the earlier of two moments: 2 hours
--    before the camera saw this reading, and when the camera last saw the item (the
--    observation time of its newest decided camera reading, a dismissed one
--    included). It is a stock hold: a person confirms it (require_reviewable) or
--    answers Nothing changed, and it is never released automatically. It cannot see
--    a check-in staged into the Receiving room: that changes the Receiving row, not
--    this one.
-- 3. The final trigger (guard_camera_stock_review_epoch, body from 20261018190000)
--    skips its "camera before count equals the record" check only for a take stamped
--    acceptance 'autonomous_drift', and only while drift is on for the workspace,
--    the halt is off and the workspace's autonomous mode is on as the gate reads it
--    (camera_attribution.autonomous_drift_on). Anything else, an approval with no
--    stamp included, is checked as before.
-- 4. Sealed packages, automatic writes only. The each-row exception (20261013033052)
--    lets a counted 'individual' reading of any package suggest a row counted in
--    each. A bag, box, carton or packet read as one item is a sealed case far more
--    often than a unit, and an automatic +1 for a case of 24 would be wrong with
--    nobody looking, so such a reading never writes by itself: it waits for a person
--    with its one-tap suggestion. The suggestion itself is unchanged.
--
-- apply_semantic_camera_result is rebuilt from its newest body (20261023060000);
-- only the lines above change.
--
-- Counts also retain exact item coverage, including unchanged lines, and the
-- stock ordering guard honours it so a delayed take cannot undo a human count.
-- Live safety: four new functions, one new table holding one row (drift on for no
-- workspace), five function bodies. No setting changes; nothing is backfilled.
-- Reversal: restore apply_semantic_camera_result from 20261023060000 and
-- guard_camera_stock_review_epoch and require_reviewable from 20261018190000 in a
-- forward migration, restore commit_scan_count from 20260803140000 and
-- stock_order_hold from 20261023060000 (existing receipt coverage may remain),
-- then drop camera_attribution.autonomous_drift_on(uuid),
-- camera_attribution.recorded_change_near(uuid,uuid),
-- camera_attribution.drift_writes_enabled(uuid) and camera_attribution.autonomy_drift.
begin;
set local lock_timeout = '10s';

-- The drift switch: one row, no client access, not even the service role. Only the
-- database owner (the Supabase SQL editor) changes it, after the shelf measurement,
-- with the team's explicit approval; nothing in the product writes it.
create table camera_attribution.autonomy_drift (
  id boolean primary key default true check (id),
  organization_ids uuid[] not null default '{}',
  reason text check (reason is null or length(reason) between 1 and 500),
  updated_at timestamptz not null default now(),
  updated_by text not null default current_user
);
insert into camera_attribution.autonomy_drift (id) values (true);
alter table camera_attribution.autonomy_drift enable row level security;
revoke all on table camera_attribution.autonomy_drift from public, anon, authenticated, service_role;

-- Who changed the switch and when, on every change.
create function camera_attribution.stamp_autonomy_drift() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.updated_at := pg_catalog.now();
  new.updated_by := current_user;
  return new;
end $$;
revoke all on function camera_attribution.stamp_autonomy_drift() from public, anon, authenticated, service_role;
create trigger autonomy_drift_stamp before update on camera_attribution.autonomy_drift
  for each row execute function camera_attribution.stamp_autonomy_drift();

create function camera_attribution.drift_writes_enabled(p_org uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((select p_org = any(d.organization_ids) from camera_attribution.autonomy_drift d where d.id), false)
$$;
revoke all on function camera_attribution.drift_writes_enabled(uuid) from public, anon, authenticated, service_role;

-- Drift may write for this workspace right now: drift on for it, the halt off, and
-- its autonomous mode on exactly as the gate reads it.
create function camera_attribution.autonomous_drift_on(p_org uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select camera_attribution.drift_writes_enabled(p_org)
    and not camera_attribution.autonomy_halted()
    and coalesce((select s.value = 'true'::jsonb from public.org_settings s
      where s.organization_id = p_org and s.key = 'vision.auto_apply_enabled'), false)
    and coalesce((select s.value->>'mode' = 'autonomous' from public.org_settings s
      where s.organization_id = p_org and s.key = 'vision.semantic_accepted_policy'), false)
$$;
revoke all on function camera_attribution.autonomous_drift_on(uuid) from public, anon, authenticated, service_role;

-- Whether a person changed the item by hand since the camera last saw it: any
-- change with no camera reading behind it, after the earlier of 2 hours before
-- this reading was seen and the observation time of the item's newest decided
-- camera reading (approved or dismissed; ever, when it has none), up to now.
create function camera_attribution.recorded_change_near(p_result uuid, p_item uuid) returns boolean
language plpgsql stable security definer set search_path = '' as $$
declare r public.inference_results%rowtype; v_seen timestamptz; v_last_observed timestamptz;
begin
  select * into strict r from public.inference_results where id=p_result;
  v_seen:=least(r.captured_at,r.created_at);
  select max(least(prior.captured_at,prior.created_at)) into v_last_observed
    from public.inference_results prior
   where prior.organization_id=r.organization_id and prior.source_room_id=r.source_room_id
     and prior.id<>p_result and prior.status in ('approved','rejected')
     and (exists(select 1 from public.inventory_changes ic
            where ic.inference_result_id=prior.id and ic.inventory_item_id=p_item)
       or lower(prior.summary->'catalog_selection'->>'inventory_item_id')=p_item::text
       or lower(prior.summary->'catalog_suggestion'->>'suggested_inventory_item_id')=p_item::text
       or lower(prior.summary->>'added_inventory_item_id')=p_item::text);
  return exists(select 1 from public.inventory_changes ic
    where ic.organization_id=r.organization_id and ic.inventory_item_id=p_item
      and ic.inference_result_id is null
      and ic.created_at>least(v_seen-interval '2 hours',coalesce(v_last_observed,'-infinity'::timestamptz)));
end $$;
revoke all on function camera_attribution.recorded_change_near(uuid,uuid) from public, anon, authenticated, service_role;

-- A person confirming the current count creates no stock delta, but must still
-- supersede older camera observations. Persist exact coverage in the existing
-- receipt, including unchanged lines; the transport maps its existing wire
-- fields explicitly, so no installed mobile payload changes. RPC grants and
-- every capability/tenant/room check remain unchanged.
create or replace function public.commit_scan_count(
  p_room uuid,
  p_request_id text,
  p_lines jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_org      uuid := public.current_organization_id();
  v_actor    uuid := auth.uid();
  v_existing public.scan_commits%rowtype;
  v_line     jsonb;
  v_item     uuid;
  v_raw      numeric;
  v_counted  integer;
  v_current  integer;
  v_change   uuid;
  v_applied  jsonb := '[]'::jsonb;
  v_count    integer := 0;
  v_receipt  jsonb;
  v_counted_items jsonb := '[]'::jsonb;
begin
  if public.role_has_capability(v_actor, 'inventory.adjust') is not true then
    raise exception 'forbidden: capability';
  end if;
  if v_org is null then
    raise exception 'forbidden: organization';
  end if;
  if p_request_id is null or btrim(p_request_id) = '' then
    raise exception 'invalid: request identity is required';
  end if;
  if p_lines is null or jsonb_typeof(p_lines) <> 'array' then
    raise exception 'invalid: lines must be an array';
  end if;

  -- Replay: return the original receipt untouched. Checked before any write so a
  -- retry can never apply a second time.
  select * into v_existing
    from public.scan_commits
   where organization_id = v_org and request_id = p_request_id;
  if found then
    return v_existing.receipt || jsonb_build_object('replayed', true);
  end if;

  -- The room must be this tenant's. Which rooms may be captured into is a
  -- product rule the client and the read layer own (reserved rooms are excluded
  -- there); what this contract guarantees is that the room is in-tenant.
  if not exists (
    select 1 from public.rooms
     where id = p_room and organization_id = v_org
  ) then
    raise exception 'not found: room';
  end if;

  for v_line in select * from jsonb_array_elements(p_lines)
  loop
    if jsonb_typeof(v_line) <> 'object' then
      raise exception 'invalid: line must be an object';
    end if;

    begin
      v_item := (v_line ->> 'inventory_item_id')::uuid;
    exception when others then
      raise exception 'invalid: inventory_item_id';
    end;

    if jsonb_typeof(v_line -> 'counted_quantity') <> 'number' then
      raise exception 'invalid: counted_quantity must be a number';
    end if;
    -- Read as numeric first: assigning straight to an integer would silently
    -- round 2.5 into a real count rather than refusing it.
    v_raw := (v_line ->> 'counted_quantity')::numeric;
    if v_raw <> trunc(v_raw) then
      raise exception 'invalid: counted_quantity must be a whole number';
    end if;
    if v_raw < 0 then
      raise exception 'invalid: counted_quantity must not be negative';
    end if;
    v_counted := v_raw::integer;

    -- Tenant AND room scoping in one predicate: an item from a sibling room, a
    -- removed row, or another organization is simply not found.
    select quantity_on_hand into v_current
      from public.inventory_items
     where id = v_item
       and organization_id = v_org
       and room_id = p_room
       and removed_at is null
     for update;
    if not found then
      raise exception 'not found: inventory item';
    end if;

    if v_counted <> v_current then
      -- 'manual', not 'camera'. apply_inventory_change_v2 refuses a camera source
      -- outright because camera-attributed writes must go through the review
      -- decision path. This is a person asserting a number they confirmed on
      -- screen; the photo only informed it. The scan provenance is not lost —
      -- it is carried in the resolution proof below.
      v_change := public.apply_inventory_change_v2(
        v_item,
        v_counted - v_current,
        'manual'::public.inventory_change_source_t,
        jsonb_build_object(
          -- 'user_confirmed' is the proof vocabulary apply_inventory_change_v2
          -- accepts, and it is the accurate one: a person read the number on
          -- screen and confirmed it. `via` keeps the scan provenance without
          -- inventing a proof kind the contract does not know.
          'kind', 'user_confirmed',
          'via', 'scan_commit',
          'room_id', p_room,
          'request_id', p_request_id,
          'counted_quantity', v_counted,
          'previous_quantity', v_current
        )
      );
      v_applied := v_applied || jsonb_build_object(
        'inventory_item_id', v_item,
        'change_id', v_change,
        'previous_quantity', v_current,
        'counted_quantity', v_counted
      );
    end if;

    v_counted_items := v_counted_items || jsonb_build_array(v_item);
    v_count := v_count + 1;
  end loop;

  v_receipt := jsonb_build_object(
    'room_id', p_room,
    'request_id', p_request_id,
    'line_count', v_count,
    'applied', v_applied,
    'counted_inventory_item_ids', v_counted_items,
    'replayed', false
  );

  insert into public.scan_commits (
    organization_id, room_id, request_id, committed_by, line_count, receipt
  ) values (
    v_org, p_room, p_request_id, v_actor, v_count, v_receipt
  ) returning id into v_change;

  return v_receipt || jsonb_build_object('commit_id', v_change);
end;
$$;

create or replace function camera_attribution.stock_order_hold(p_result uuid,p_item uuid,
  out reason text,out blocking_result_id uuid)
language plpgsql security definer set search_path = '' as $$
declare r public.inference_results%rowtype; v_seen timestamptz; v_baseline timestamptz; v_created timestamptz;
begin
  select * into strict r from public.inference_results where id=p_result;
  select created_at into v_created from public.inventory_items where id=p_item
    and organization_id=r.organization_id and room_id=r.source_room_id and removed_at is null;
  if not found then reason:='inventory item not in source room'; return; end if;
  v_seen:=least(r.captured_at,r.created_at);
  select greatest(v_created,max(case when ic.inference_result_id is null then ic.created_at
    else least(prior.captured_at,prior.created_at) end)) into v_baseline
    from public.inventory_changes ic left join public.inference_results prior
      on prior.id=ic.inference_result_id and prior.organization_id=r.organization_id
    where ic.organization_id=r.organization_id and ic.inventory_item_id=p_item
      and ic.inference_result_id is distinct from p_result
      -- A relative change adds or removes stock without counting it. Camera rows
      -- keep their own rule; manual, unknown and correction rows may be a count,
      -- except an Undo (undo_of_change_id), which only reverses one change.
      and (ic.inference_result_id is not null or not (ic.transfer_id is not null
        or ic.undo_of_change_id is not null
        or ic.source in ('purchased','grant_funded','vendor_delivery','internal_transfer',
          'transfer','customer_return','return','sample','kitchen_use','waste')));
  -- A confirmed count is a new baseline even when it changed no quantity.
  -- New receipts name every counted item. Older single-item counts retain their
  -- request identity; other old receipts prove only their changed lines.
  select greatest(v_baseline,max(sc.created_at)) into v_baseline
    from public.scan_commits sc
    where sc.organization_id=r.organization_id and sc.room_id=r.source_room_id
      and sc.created_at>v_baseline
      and case
        when pg_catalog.jsonb_typeof(sc.receipt->'counted_inventory_item_ids')='array'
          then sc.receipt->'counted_inventory_item_ids' ? p_item::text
        when pg_catalog.split_part(sc.request_id,':',1)='item-count'
          then lower(pg_catalog.split_part(sc.request_id,':',2))=p_item::text
        when pg_catalog.split_part(sc.request_id,':',1)='camera-review'
          then lower(pg_catalog.split_part(sc.request_id,':',3))=p_item::text
        else exists(select 1 from pg_catalog.jsonb_array_elements(
          case when pg_catalog.jsonb_typeof(sc.receipt->'applied')='array'
            then sc.receipt->'applied' else '[]'::jsonb end) line
          where lower(line->>'inventory_item_id')=p_item::text)
      end;
  if v_seen<v_baseline then reason:='stock changed after camera observation'; return; end if;
  select earlier.id into blocking_result_id from public.inference_results earlier
    where earlier.organization_id=r.organization_id and earlier.source_room_id=r.source_room_id
      and earlier.id<>r.id and earlier.status in ('pending','needs_review')
      and earlier.monitoring_config_revision=r.monitoring_config_revision
      and least(earlier.captured_at,earlier.created_at)>v_baseline
      and least(earlier.captured_at,earlier.created_at)<v_seen
      and ((earlier.summary->'catalog_selection'->>'status'='matched'
        and lower(earlier.summary->'catalog_selection'->>'inventory_item_id')=p_item::text)
        or exists(select 1 from pg_catalog.jsonb_array_elements(case
          when pg_catalog.jsonb_typeof(earlier.pending_deltas)='array' then earlier.pending_deltas else '[]'::jsonb end) d
          where lower(d->>'inventory_item_id')=p_item::text or lower(d->>'suggested_inventory_item_id')=p_item::text))
    order by least(earlier.captured_at,earlier.created_at),earlier.id
    limit 1;
  if blocking_result_id is not null then reason:='earlier camera movement needs review'; end if;
end $$;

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
    -- movement or later count holding it, and the final stock trigger. Drift
    -- (20261023193000) is the one exception, for takes under autonomous mode in a
    -- workspace drift is on for: see below.
    if v_result.summary ? 'quantity_evidence' and v_item is not null then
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

-- All approval surfaces and automatic writes already pass this final trigger.
create or replace function public.guard_camera_stock_review_epoch() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_epoch uuid; v_room uuid; v_item uuid; v_conflict text; v_before bigint;
begin
  if new.status='approved' and (tg_op='INSERT' or old.status is distinct from 'approved') then
    select r.id,s.capture_epoch into v_room,v_epoch from public.rooms r
      join public.camera_stock_state s on s.room_id=r.id
      where r.id=coalesce(new.source_room_id,(select room_id from public.cameras where id=new.camera_id and organization_id=new.organization_id))
        and r.organization_id=new.organization_id;
    if v_epoch is not null and (new.source_room_id is distinct from v_room
      or right(coalesce(new.monitoring_config_revision,''),43) is distinct from ':stock:'||v_epoch::text) then
      raise exception 'conflict: movement predates starting stock';
    end if;
    -- The ordering rule concerns text camera readings, never retired webcam
    -- or embedding-era results whose timestamps/identity have a different contract.
    if new.summary->>'contract'='semantic-v1' then
      for v_item in select distinct inventory_item_id from public.inventory_changes
        where inference_result_id=new.id and organization_id=new.organization_id loop
        v_conflict:=camera_attribution.stock_order_conflict(new.id,v_item);
        if v_conflict is not null then raise exception 'conflict: %',v_conflict; end if;
        -- Only an automatic write needs the camera's shelf count to equal the
        -- room's: nobody looked. A person who approved (reviewed_by) applies the
        -- movement to the count as it stands, which may include stock off the shelf.
        if new.reviewed_by is null
          and new.summary ? 'quantity_evidence'
          and lower(new.summary->'catalog_selection'->>'inventory_item_id')=v_item::text
          and camera_attribution.valid_stock_quantity(new.summary)
          and new.summary->'quantity_evidence'->'before'<>'null'::jsonb
          -- A drift write (20261023193000) applies a take to a record it knows
          -- differs. Its stamp counts only while drift may write for the workspace;
          -- an approval with no stamp is checked as before.
          and not (coalesce(new.summary->'receipt'->>'acceptance','')='autonomous_drift'
            and new.summary->'semantic'->>'direction'='taken'
            and camera_attribution.autonomous_drift_on(new.organization_id)) then
          select ii.quantity_on_hand::bigint-sum(ic.quantity_delta)::bigint into v_before
            from public.inventory_items ii join public.inventory_changes ic on ic.inventory_item_id=ii.id
            where ii.id=v_item and ii.organization_id=new.organization_id
              and ic.inference_result_id=new.id and ic.organization_id=new.organization_id
            group by ii.quantity_on_hand;
          if v_before is distinct from (new.summary->'quantity_evidence'->>'before')::integer then
            raise exception 'conflict: camera starting count differs from stock';
          end if;
        end if;
      end loop;
    end if;
  end if;
  return new;
end $$;

create or replace function camera_attribution.require_reviewable(p_result uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare v_reason text;
begin
  select summary->>'review_reason' into v_reason from public.inference_results
    where id=p_result and organization_id=public.current_organization_id()
      and status='needs_review' for update;
  if v_reason is not null and v_reason<>''
    and v_reason not in ('action_unknown','product_identity_ambiguous','product_size_unreadable',
      'semantic_policy_not_accepted','product_identity_unreviewed',
      'stock_count_unobserved','earlier_movement_unresolved',
      'quantity_state_conflict','stock_changed_after_observation','possible_recorded_duplicate') then
    raise exception 'conflict: camera review requires setup or a current stock check';
  end if;
end $$;
revoke all on function camera_attribution.require_reviewable(uuid)
  from public,anon,authenticated,service_role;

commit;
