-- Approved on 2026-10-18: "I approve the database migration
-- 20261018190000_camera_review_dead_ends.sql and its pgTAP tests as planned".
-- Three review dead ends from the 2026-10-18 camera audit, each of which could
-- lose a correct camera reading.
--
-- 1. guard_camera_stock_review_epoch (20261013033052) refused EVERY approval whose
--    camera "before" count differed from the room's count, a person's included.
--    The camera counts only the watched shelf, so a room holding stock elsewhere,
--    or a count that drifted, could never confirm a real take. The equality
--    protects an automatic write (CLAUDE.md: "Automatic writes require the
--    recorded count to equal the observed before count"). apply_semantic_camera_result
--    already parks a mismatch as quantity_state_conflict before writing, and this
--    trigger stays its backstop. A person's approval sets reviewed_by
--    (legacy_approve, legacy_approve_items); the automatic writer never does. A
--    person's confirm applies the movement to the current count, so
--    quantity_state_conflict becomes answerable by a person.
--
-- 2. stock_order_conflict let ANY later stock write supersede a waiting reading.
--    A delivery, purchase, transfer, usage, waste, sample or return changes stock
--    without counting it, so the earlier movement still has to be applied: the
--    deltas commute. Only a write that may be a count (manual, unknown), an undo
--    (correction) or an unlinked camera row is a new baseline now. Rows tied to
--    another camera reading keep that reading's observation time, as before. A
--    reading parked as stock_changed_after_observation therefore becomes
--    answerable; the final trigger still refuses it while it is superseded. The
--    rule moves into stock_order_hold, which also names the earliest reading that
--    blocks; stock_order_conflict wraps it with the same answers for its callers.
--    public.camera_review_holds lets the review queue ask the same rule before a
--    person taps, instead of the web re-implementing it.
--
-- 3. legacy_apply (20261011213141) parks every reading in a room with more than
--    one network camera (paused ones count) as multiple_camera_coverage, which can
--    only be dismissed, while the cloud still bills each clip. Until cross-camera
--    event identity exists (PM-554), set_room_camera refuses a second network
--    camera in a room. Every assignment path goes through it:
--    activate_camera_for_room (setup, Move room, phone setup),
--    replace_camera_for_room and the handheld. A retired browser camera does not
--    count, as in legacy_apply. replace_camera_for_room detaches the old camera
--    first, so replacing still works. A camera already in the room may be
--    re-activated. Rooms that already hold two cameras are not touched.
--
-- Production, read-only on 2026-10-18: no room holds two network cameras, no
-- reading was ever parked as multiple_camera_coverage, no semantic reading was
-- approved automatically, and 7 semantic readings wait (3 with a counted before).
-- No data repair is needed.
--
-- Live safety: function bodies plus two new functions; no table is rewritten. The
-- running web calls the same RPCs and maps the same messages; camera_review_holds
-- is unused until the matching web deploys. Reversal: restore
-- guard_camera_stock_review_epoch, stock_order_conflict and require_reviewable from
-- 20261013033052 and set_room_camera from 20260908180519, then drop
-- public.camera_review_holds(uuid[]) and camera_attribution.stock_order_hold(uuid,uuid).
begin;
set local lock_timeout = '10s';

-- Called while the writer holds inventory's lock, and by the read below. A later
-- count is the item's new baseline; an older unreviewed delta cannot be added to
-- it later. Only earlier unresolved readings tied to THIS item hold it back, and
-- the earliest of them is named so the queue can lead a person to it.
create function camera_attribution.stock_order_hold(p_result uuid,p_item uuid,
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
      -- keep their own rule; manual, unknown and correction rows may be a count.
      and (ic.inference_result_id is not null or not (ic.transfer_id is not null
        or ic.source in ('purchased','grant_funded','vendor_delivery','internal_transfer',
          'transfer','customer_return','return','sample','kitchen_use','waste')));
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
revoke all on function camera_attribution.stock_order_hold(uuid,uuid) from public,anon,authenticated,service_role;

create or replace function camera_attribution.stock_order_conflict(p_result uuid,p_item uuid) returns text
language plpgsql security definer set search_path = '' as $$
begin
  return (select h.reason from camera_attribution.stock_order_hold(p_result,p_item) h);
end $$;
revoke all on function camera_attribution.stock_order_conflict(uuid,uuid) from public,anon,authenticated,service_role;

-- All approval surfaces and automatic writes already pass this final trigger.
-- Refusal rolls the count, ledger and result transition back as one transaction.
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
          and new.summary->'quantity_evidence'->'before'<>'null'::jsonb then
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

-- These holds can be answered by a person. Ordering is rechecked against the
-- current ledger by the final stock trigger, so a reading that is still
-- superseded is refused there, and resolving an earlier reading releases a later
-- one without rewriting its original evidence.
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
      'quantity_state_conflict','stock_changed_after_observation') then
    raise exception 'conflict: camera review requires setup or a current stock check';
  end if;
end $$;
revoke all on function camera_attribution.require_reviewable(uuid)
  from public,anon,authenticated,service_role;

-- The review queue's question before a tap: for each waiting text reading of the
-- caller's organization and each room item it is tied to (the camera's choice,
-- the gate's suggestion or a resolved change), whether a newer count superseded
-- it or an earlier reading of that item must be answered first. Read-only; the
-- final trigger stays the authority at approval.
create function public.camera_review_holds(p_result_ids uuid[])
returns table(result_id uuid,inventory_item_id uuid,hold text,blocking_result_id uuid)
language plpgsql stable security definer set search_path = '' as $$
declare v_org uuid:=public.current_organization_id();
begin
  if v_org is null then raise exception 'forbidden: result not in org'; end if;
  if p_result_ids is null or pg_catalog.cardinality(p_result_ids)=0 then return; end if;
  if pg_catalog.cardinality(p_result_ids)>50 then
    raise exception 'invalid: ask about at most 50 readings at once';
  end if;
  return query
    select r.id,t.item,
      case h.reason when 'stock changed after camera observation' then 'superseded'
        else 'earlier_waiting' end,
      h.blocking_result_id
    from public.inference_results r
    cross join lateral (
      select distinct lower(v.id)::uuid as item from (
        select r.summary->'catalog_selection'->>'inventory_item_id' as id
          where r.summary->'catalog_selection'->>'status'='matched'
        union all
        select d->>'inventory_item_id' from pg_catalog.jsonb_array_elements(case
          when pg_catalog.jsonb_typeof(r.pending_deltas)='array' then r.pending_deltas else '[]'::jsonb end) d
        union all
        select d->>'suggested_inventory_item_id' from pg_catalog.jsonb_array_elements(case
          when pg_catalog.jsonb_typeof(r.pending_deltas)='array' then r.pending_deltas else '[]'::jsonb end) d
      ) v
      where v.id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    ) t
    cross join lateral camera_attribution.stock_order_hold(r.id,t.item) h
    where r.id=any(p_result_ids) and r.organization_id=v_org and r.status='needs_review'
      and r.summary->>'contract'='semantic-v1'
      and h.reason in ('stock changed after camera observation','earlier camera movement needs review');
end $$;
revoke all on function public.camera_review_holds(uuid[]) from public,anon,authenticated,service_role;
grant execute on function public.camera_review_holds(uuid[]) to authenticated;

-- The one assignment seam. Until cross-camera event identity exists (PM-554), a
-- room holds one network camera: a second one would park every reading as
-- multiple_camera_coverage. Counted exactly as legacy_apply counts coverage.
create or replace function public.set_room_camera(p_id uuid,p_camera_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare v_org uuid:=public.current_organization_id(); v_previous uuid;
  v_type public.cameras.connection_type%type; v_room_name text;
begin
  if v_org is null or public.is_owner_or_manager() is not true then
    raise exception 'forbidden: admin access required to assign cameras';
  end if;
  if p_camera_id is null then
    raise exception 'invalid: choose the camera to detach';
  end if;
  select room_id,connection_type into v_previous,v_type from public.cameras
    where id=p_camera_id and organization_id=v_org for update;
  if not found then raise exception 'forbidden: camera not found in org'; end if;
  perform 1 from public.rooms where organization_id=v_org and id in (p_id,v_previous)
    order by id for update;
  select name into v_room_name from public.rooms where id=p_id and organization_id=v_org;
  if not found then
    raise exception 'forbidden: room not found in org';
  end if;
  perform set_config('procuremate.camera_assignment_rpc','1',true);
  update public.cameras set room_id=p_id where id=p_camera_id and organization_id=v_org
    and room_id is distinct from p_id;
  perform set_config('procuremate.camera_assignment_rpc','',true);
  -- Checked after the write, so the camera's own guards (a reserved room, a
  -- discovery reconnected to a saved camera) answer first; raising rolls it back.
  if v_previous is distinct from p_id and v_type not in ('webcam','phone') and exists(
    select 1 from public.cameras other where other.organization_id=v_org and other.room_id=p_id
      and other.id<>p_camera_id and other.connection_type not in ('webcam','phone')) then
    raise exception 'conflict: % already has a camera. Replace it or choose another room.',v_room_name;
  end if;
end $$;

notify pgrst, 'reload schema';
commit;
