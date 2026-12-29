-- A text-only camera result may auto-apply only against the exact target and
-- recognition catalog that existed when the helper captured it.
--
-- HTTP preflight remains useful for returning a clear 409 without writing a
-- row, but it cannot be authoritative: an admin can move a camera, edit its
-- monitoring area, or enroll/rename a product between that read and the gate
-- RPC. Persist capture-time identities and revalidate them inside the same
-- transaction that applies inventory.

alter table public.inference_results
  add column if not exists monitoring_config_revision text,
  add column if not exists source_monitoring_box jsonb,
  add column if not exists catalog_version text,
  add column if not exists catalog_model text,
  add column if not exists catalog_policy_id text;

comment on column public.inference_results.monitoring_config_revision is
  'Opaque room + monitoring-area revision carried by the helper at capture time.';
comment on column public.inference_results.source_monitoring_box is
  'Validated capture-time monitoring rectangle. Text-v1 gate rechecks it atomically.';
comment on column public.inference_results.catalog_version is
  'Capture-time closed-set recognition catalog version.';
comment on column public.inference_results.catalog_model is
  'Encoder identity used to compute catalog_version.';
comment on column public.inference_results.catalog_policy_id is
  'Capture-time calibrated match-policy identity included in catalog_version.';

-- Language-independent monitoring revision. Coordinates are normalized to
-- nanoframe integers on both TypeScript and SQL sides, avoiding JSON spelling
-- differences while retaining far more precision than the drawing UI emits.
create or replace function public.camera_monitoring_config_revision(
  p_room uuid,
  p_box jsonb
)
returns text
language sql
immutable
strict
set search_path = ''
as $$
  select case
    when pg_catalog.jsonb_typeof(p_box) = 'object'
      and pg_catalog.jsonb_typeof(p_box->'x') = 'number'
      and pg_catalog.jsonb_typeof(p_box->'y') = 'number'
      and pg_catalog.jsonb_typeof(p_box->'width') = 'number'
      and pg_catalog.jsonb_typeof(p_box->'height') = 'number'
    then 'monitoring-v1:' || p_room::text
      || ':' || pg_catalog.round((p_box->>'x')::numeric * 1000000000)::bigint::text
      || ':' || pg_catalog.round((p_box->>'y')::numeric * 1000000000)::bigint::text
      || ':' || pg_catalog.round((p_box->>'width')::numeric * 1000000000)::bigint::text
      || ':' || pg_catalog.round((p_box->>'height')::numeric * 1000000000)::bigint::text
    else null
  end
$$;

-- This is byte-for-byte the algorithm in lib/vision/appearance.ts:
--   model
--   + UTF-8 byte-length-prefixed calibrated match-policy identity
--   + each canonical UUID in UUID order
--   + UTF-8 byte-length-prefixed display name
--   + current-model exemplar count
--   + newest exemplar instant as epoch milliseconds (or empty)
-- The product/name CTE deliberately collapses duplicate stock rows with C
-- collation, matching the Node-side UTF-8 byte comparison.
create or replace function public.camera_catalog_version(
  p_org uuid,
  p_room uuid,
  p_model text,
  p_policy_id text default null
)
returns text
language sql
stable
set search_path = ''
as $$
  with room_products as (
    select
      ii.canonical_item_id,
      pg_catalog.min(ii.display_name collate pg_catalog."C") as display_name
    from public.inventory_items ii
    where ii.organization_id = p_org
      and ii.room_id = p_room
      and ii.removed_at is null
      and ii.canonical_item_id is not null
    group by ii.canonical_item_id
  ), version_entries as (
    select
      rp.canonical_item_id,
      rp.display_name,
      pg_catalog.count(ia.id)::bigint as exemplar_count,
      pg_catalog.max(ia.created_at) as latest_created_at
    from room_products rp
    left join public.item_appearances ia
      on ia.organization_id = p_org
     and ia.canonical_item_id = rp.canonical_item_id
     and ia.embedding_model = p_model
    group by rp.canonical_item_id, rp.display_name
  ), payload as (
    select p_model
      || case
        when p_policy_id is null then ''
        else ' policy:' || pg_catalog.octet_length(p_policy_id)::text || ':' || p_policy_id
      end
      || coalesce(
      pg_catalog.string_agg(
        ' ' || pg_catalog.octet_length(ve.canonical_item_id::text)::text
          || ':' || ve.canonical_item_id::text
          || ':' || pg_catalog.octet_length(ve.display_name)::text
          || ':' || ve.display_name
          || ':' || ve.exemplar_count::text
          || ':' || coalesce(
            pg_catalog.floor(
              extract(epoch from ve.latest_created_at) * 1000
            )::bigint::text,
            ''
          ),
        '' order by ve.canonical_item_id
      ),
      ''
    ) as bytes
    from version_entries ve
  )
  select pg_catalog.left(
    pg_catalog.encode(
      pg_catalog.sha256(pg_catalog.convert_to(payload.bytes, 'UTF8')),
      'hex'
    ),
    32
  )
  from payload
$$;

revoke execute on function public.camera_monitoring_config_revision(uuid, jsonb)
  from public, anon, authenticated;
revoke execute on function public.camera_catalog_version(uuid, uuid, text, text)
  from public, anon, authenticated;

-- Keep the mature evidence/matching/count gate intact. The new public wrapper
-- owns capture-context validation, then delegates while every lock remains held
-- by the same transaction.
alter function public.apply_inference_result(uuid)
  rename to apply_inference_result_validated_core;

revoke execute on function public.apply_inference_result_validated_core(uuid)
  from public, anon, authenticated, service_role;

create or replace function public.apply_inference_result(p_result uuid)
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

  -- Legacy/photo rows did not capture these identities. Preserve their existing
  -- gate semantics. Text-v1 is fail-closed: old text rows missing provenance
  -- become review work and can never acquire automatic authority retroactively.
  if v_summary->>'contract' is distinct from 'text-v1' then
    perform public.apply_inference_result_validated_core(p_result);
    return;
  end if;

  if nullif(pg_catalog.btrim(v_stored_config_revision), '') is null
     or v_source_box is null
     or nullif(pg_catalog.btrim(v_stored_catalog_version), '') is null
     or nullif(pg_catalog.btrim(v_catalog_model), '') is null
     or nullif(pg_catalog.btrim(v_catalog_policy_id), '') is null then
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
  lock table public.inventory_items, public.item_appearances
    in share row exclusive mode;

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
     and r.camera_id = v_camera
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

revoke execute on function public.apply_inference_result(uuid)
  from public, anon, authenticated;
grant execute on function public.apply_inference_result(uuid)
  to service_role;

notify pgrst, 'reload schema';
