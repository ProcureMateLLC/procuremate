-- Two camera review gate fixes from the 2026-10-11 audit.
--
-- 1. Both review RPCs asked for the inventory table lock before they knew who
--    was asking. public.approve_inference_result and
--    public.approve_inference_result_items (20260923173346, not redefined since)
--    run try_apply, then require_reviewable, then `lock table
--    public.inventory_items, public.item_appearances in share row exclusive
--    mode`, and only after that do legacy_approve (20260801010000) and
--    legacy_approve_items (20261009141116) check vision.accept and the caller's
--    organization. try_apply returns false for a result outside the caller's
--    organization or with no attribution observation (every result today), and
--    require_reviewable (20261006155026) passes when no row matches. Both
--    wrappers are granted to `authenticated`, so any signed-in account could
--    request that lock through PostgREST: another organization, a removed
--    member, an account with no users row, a random id. While the request waits
--    behind an in-flight stock write, and while it is held, every
--    INSERT/UPDATE/DELETE on inventory_items queues behind it, for every
--    tenant. Nothing bounded the wait.
--
--    Fix: in the unlinked-result branch of both wrappers, the new private check
--    camera_attribution.require_review_access runs before the lock. It makes
--    the checks the legacy writers make under that lock, in the same order and
--    with the same messages: 'forbidden: capability' without vision.accept,
--    'forbidden: result not in org' with no current organization or for a
--    result outside it, and 'conflict: result not awaiting review' for a
--    decided result, the exact message apps/web/lib/review/decide.ts relays as
--    "Already reviewed". A caller the writer accepted is accepted here with the
--    same answers; anyone else is refused without queueing. The legacy checks
--    stay where they are and re-read the row under the lock. The lock wait is
--    then bounded by `set local lock_timeout = '5s'`, so an authorized review
--    that lands behind a long write fails with a lock timeout instead of
--    holding every tenant's writers in the queue.
--
--    require_reviewable is unchanged. try_apply also calls it for an
--    attributed result, which may still be 'pending' there, so making it refuse
--    a row that is not needs_review would change that path's answers. try_apply
--    itself already checks the capability and organization before its own
--    lock. The service-role path is unchanged: apply_inference_result is not
--    touched, the wrappers stay granted to `authenticated` only, and a SQL
--    caller carrying a service-role claim passes or fails the new check exactly
--    as it passed or failed the legacy one, because both read the same
--    auth.uid() and current_organization_id().
--
-- 2. A retired browser camera made every Helper reading in its room a card that
--    can only be dismissed. legacy_apply (20260908180519, renamed from
--    apply_inference_result by 20260923173346 and not redefined since) counted
--    every camera row in the room and parked the reading as
--    multiple_camera_coverage when there was more than one. require_reviewable
--    refuses that reason. Browser cameras (connection_type 'webcam' or 'phone')
--    were retired in October 2026 and capture nothing, but they keep their
--    room_id until someone removes them. They no longer count. A paused network
--    camera still does, since it can be resumed onto the same shelf
--    (camera_semantic_product_gate.test.sql pins that).
--
--    Production, read-only on 2026-10-11: 2 retired browser cameras still hold
--    a room, no room has one beside a Helper camera, and no card carries
--    multiple_camera_coverage. Nothing was filed under the false reason, so no
--    data repair is needed.
--
-- Live safety: function bodies and one new private function; no table is
-- rewritten. Public signatures and grants are unchanged, so generated types do
-- not change, and the running web calls the same RPCs and maps the same
-- messages. Reversal: restore both wrappers from 20260923173346 and
-- legacy_apply from 20260908180519 (as camera_attribution.legacy_apply), then
-- drop camera_attribution.require_review_access(uuid).
begin;
set local lock_timeout = '10s';

-- The legacy writers' own checks, made before either review wrapper asks for
-- the inventory table lock. Reached only through those wrappers; no grant.
create or replace function camera_attribution.require_review_access(p_result uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare v_org uuid := public.current_organization_id(); v_status text;
begin
  if public.role_has_capability(auth.uid(), 'vision.accept') is not true then
    raise exception 'forbidden: capability';
  end if;
  if v_org is null then raise exception 'forbidden: result not in org'; end if;
  select ir.status into v_status from public.inference_results ir
   where ir.id = p_result and ir.organization_id = v_org;
  if not found then raise exception 'forbidden: result not in org'; end if;
  if v_status is distinct from 'needs_review' then
    raise exception 'conflict: result not awaiting review';
  end if;
end $$;
revoke all on function camera_attribution.require_review_access(uuid)
  from public, anon, authenticated, service_role;

create or replace function public.approve_inference_result(p_result uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not camera_attribution.try_apply(p_result,'review',null) then
    perform camera_attribution.require_review_access(p_result);
    perform camera_attribution.require_reviewable(p_result);
    -- Match automatic application and attributed review: inventory before
    -- camera/room. Otherwise an unlinked review can hold the camera while
    -- waiting for inventory held by an attributed action waiting for camera.
    set local lock_timeout = '5s';
    lock table public.inventory_items, public.item_appearances in share row exclusive mode;
    perform camera_attribution.legacy_approve(p_result);
  end if;
end $$;
create or replace function public.approve_inference_result_items(p_result uuid,p_items jsonb) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not camera_attribution.try_apply(p_result,'review_items',p_items) then
    perform camera_attribution.require_review_access(p_result);
    perform camera_attribution.require_reviewable(p_result);
    set local lock_timeout = '5s';
    lock table public.inventory_items, public.item_appearances in share row exclusive mode;
    perform camera_attribution.legacy_approve_items(p_result,p_items);
  end if;
end $$;
revoke all on function public.approve_inference_result(uuid) from public,anon,authenticated,service_role;
grant execute on function public.approve_inference_result(uuid) to authenticated;
revoke all on function public.approve_inference_result_items(uuid,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.approve_inference_result_items(uuid,jsonb) to authenticated;

create or replace function camera_attribution.legacy_apply(p_result uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_is_service boolean := auth.role() = 'service_role';
  v_org uuid;
  v_camera uuid;
  v_room uuid;
  v_status_existing text;
  v_summary jsonb;
  v_deltas jsonb;
  v_stored_config_revision text;
  v_source_box jsonb;
  v_stored_catalog_version text;
  v_catalog_model text;
  v_catalog_policy_id text;
  v_current_box jsonb;
  v_current_config_revision text;
  v_current_catalog_version text;
  -- These names and the exact-match constant make the wrapper's safety
  -- contract visible to schema tests; the delegated core enforces them.
  c_auto_match constant numeric := 0.95;
  v_machine_corroborated boolean;
  v_event_evidence_verified boolean;
  v_quantity_basis text;
begin
  if v_is_service then
    select
      ir.organization_id,
      ir.camera_id,
      ir.source_room_id,
      ir.status,
      ir.summary,
      ir.deltas,
      ir.monitoring_config_revision,
      ir.source_monitoring_box,
      ir.catalog_version,
      ir.catalog_model,
      ir.catalog_policy_id
    into
      v_org,
      v_camera,
      v_room,
      v_status_existing,
      v_summary,
      v_deltas,
      v_stored_config_revision,
      v_source_box,
      v_stored_catalog_version,
      v_catalog_model,
      v_catalog_policy_id
    from public.inference_results ir
    where ir.id = p_result
    for update;
    if not found then
      raise exception 'not found: inference result';
    end if;
  else
    v_org := public.current_organization_id();
    if public.role_has_capability(auth.uid(), 'vision.accept') is not true then
      raise exception 'forbidden: capability';
    end if;
    select
      ir.camera_id,
      ir.source_room_id,
      ir.status,
      ir.summary,
      ir.deltas,
      ir.monitoring_config_revision,
      ir.source_monitoring_box,
      ir.catalog_version,
      ir.catalog_model,
      ir.catalog_policy_id
    into
      v_camera,
      v_room,
      v_status_existing,
      v_summary,
      v_deltas,
      v_stored_config_revision,
      v_source_box,
      v_stored_catalog_version,
      v_catalog_model,
      v_catalog_policy_id
    from public.inference_results ir
    where ir.id = p_result
      and ir.organization_id = v_org
    for update;
    if not found then
      raise exception 'forbidden: result not in org';
    end if;
  end if;

  if v_status_existing is distinct from 'pending'
     or exists (
       select 1
       from public.inventory_changes ic
       where ic.inference_result_id = p_result
     ) then
    return;
  end if;

  -- Without cross-camera event identity, overlapping views cannot safely
  -- claim independent stock changes. Lock the target against assignments before
  -- counting siblings, and use the same inventory -> camera -> room order as
  -- the validated gate below. Manual review remains available.
  lock table public.inventory_items, public.item_appearances in share row exclusive mode;
  perform 1 from public.cameras where id=v_camera and organization_id=v_org for update;
  perform 1 from public.rooms where organization_id=v_org
    and id=coalesce(v_room,(select room_id from public.cameras where id=v_camera and organization_id=v_org)) for update;
  -- A retired browser camera (webcam/phone) keeps its room but watches nothing,
  -- so it is not a second view. A paused network camera still is.
  if (select count(*) from public.cameras where organization_id=v_org
    and room_id=coalesce(v_room,(select room_id from public.cameras where id=v_camera and organization_id=v_org))
    and connection_type not in ('webcam','phone'))>1 then
    update public.inference_results set status='needs_review',pending_deltas=coalesce(v_deltas,'[]'::jsonb),
      summary=coalesce(summary,'{}'::jsonb)||jsonb_build_object('review_reason','multiple_camera_coverage')
      where id=p_result;
    return;
  end if;

  -- Legacy/photo rows did not capture these identities. Preserve their existing
  -- gate semantics. Text-v1 is fail-closed: old text rows missing provenance
  -- become review work and can never acquire automatic authority retroactively.
  if coalesce(v_summary->>'contract', '') not in ('text-v1', 'semantic-v1') then
    perform public.apply_inference_result_validated_core(p_result);
    return;
  end if;

  if nullif(pg_catalog.btrim(v_stored_config_revision), '') is null
     or v_source_box is null
     or (v_summary->>'contract' = 'text-v1' and (
       nullif(pg_catalog.btrim(v_stored_catalog_version), '') is null
       or nullif(pg_catalog.btrim(v_catalog_model), '') is null
       or nullif(pg_catalog.btrim(v_catalog_policy_id), '') is null)) then
    update public.inference_results
       set status = 'needs_review',
           pending_deltas = coalesce(v_deltas, '[]'::jsonb)
     where id = p_result;
    return;
  end if;

  -- SHARE ROW EXCLUSIVE blocks INSERT/UPDATE/DELETE on both catalog relations,
  -- including enrollment phantoms, while remaining compatible with reads. It is
  -- self-exclusive so two gates cannot deadlock while upgrading to the inventory
  -- UPDATE performed by the delegated core. The RPC is deliberately short and
  -- contains no network IO.


  perform 1
    from public.cameras c
   where c.id = v_camera
     and c.organization_id = v_org
   for update;
  if not found then
    update public.inference_results
       set status = 'needs_review',
           pending_deltas = coalesce(v_deltas, '[]'::jsonb)
     where id = p_result;
    return;
  end if;

  perform 1
    from public.rooms r
   where r.id = v_room
     and r.organization_id = v_org
     and r.id = (select room_id from public.cameras where id=v_camera and organization_id=v_org)
     and pg_catalog.lower(r.name) not in ('unassigned', 'receiving')
   for update;
  if not found then
    update public.inference_results
       set status = 'needs_review',
           pending_deltas = coalesce(v_deltas, '[]'::jsonb)
     where id = p_result;
    return;
  end if;

  -- Lock every zone for this camera before choosing the oldest Inventory area.
  -- Existing edits/deletes now block on their row, and a new/reassigned zone's
  -- FK key-share lock blocks on the camera FOR UPDATE above.
  perform 1
    from public.zones z
   where z.camera_id = v_camera
     and z.organization_id = v_org
   order by z.id
   for update;

  select z.bounding_box
    into v_current_box
    from public.zones z
   where z.camera_id = v_camera
     and z.organization_id = v_org
     and z.label = 'Inventory area'
   order by z.created_at, z.id
   limit 1;

  v_current_config_revision :=
    public.camera_monitoring_config_revision(v_room, v_current_box);
  if v_current_box is distinct from v_source_box
     or v_current_config_revision is distinct from v_stored_config_revision then
    update public.inference_results
       set status = 'needs_review',
           pending_deltas = coalesce(v_deltas, '[]'::jsonb)
     where id = p_result;
    return;
  end if;

  if v_summary->>'contract' = 'semantic-v1' then
    -- Policy acceptance is a service-only authority. The semantic path also
    -- rechecks the paired agent under lock, closing revocation/ownership races.
    perform 1 from public.agents a
      join public.inference_results ir on ir.agent_ref = a.id
      join public.cameras c on c.id = ir.camera_id and c.agent_ref = a.id
      where ir.id = p_result and a.organization_id = v_org
        and a.status in ('online', 'offline') and c.status = 'active'
      for update of a;
    if not found or pg_catalog.jsonb_typeof(v_current_box) is distinct from 'object'
       or coalesce((v_current_box->>'width')::numeric, 0) <= 0
       or coalesce((v_current_box->>'height')::numeric, 0) <= 0
       or coalesce((v_current_box->>'x')::numeric, -1) < 0
       or coalesce((v_current_box->>'y')::numeric, -1) < 0
       or (v_current_box->>'x')::numeric + (v_current_box->>'width')::numeric > 1
       or (v_current_box->>'y')::numeric + (v_current_box->>'height')::numeric > 1
       or ((v_current_box->>'width')::numeric = 1 and (v_current_box->>'height')::numeric = 1) then
      update public.inference_results set status = 'needs_review',
        pending_deltas = coalesce(v_deltas, '[]'::jsonb) where id = p_result;
      return;
    end if;
    perform public.apply_semantic_camera_result(p_result);
    return;
  end if;

  -- Explicit row locks document and preserve the inference-writer lock contract;
  -- the table lock above is what closes INSERT/DELETE phantoms.
  perform 1
    from public.inventory_items ii
   where ii.organization_id = v_org
     and ii.room_id = v_room
     and ii.removed_at is null
   order by ii.id
   for update;

  perform 1
    from public.item_appearances ia
   where ia.organization_id = v_org
     and ia.canonical_item_id in (
       select ii.canonical_item_id
       from public.inventory_items ii
       where ii.organization_id = v_org
         and ii.room_id = v_room
         and ii.removed_at is null
         and ii.canonical_item_id is not null
     )
   order by ia.id
   for update;

  v_current_catalog_version := public.camera_catalog_version(
    v_org,
    v_room,
    v_catalog_model,
    v_catalog_policy_id
  );
  if v_current_catalog_version is distinct from v_stored_catalog_version then
    update public.inference_results
       set status = 'needs_review',
           pending_deltas = coalesce(v_deltas, '[]'::jsonb)
     where id = p_result;
    return;
  end if;

  perform public.apply_inference_result_validated_core(p_result);
end;
$$;

revoke all on function camera_attribution.legacy_apply(uuid)
  from public, anon, authenticated, service_role;

notify pgrst, 'reload schema';
commit;
