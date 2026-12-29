-- Camera semantic gate: a product's size is required to CREATE it, not to recognise it.
--
-- The gate refused every packaged product (anything but 'each') whose observed
-- size was empty. Measured on a customer's cabinet camera on 2026-09-18, that
-- rule can never be met: the net quantity is printed about 3 mm tall and is
-- illegible at camera distance even in a still, tightly cropped view. The
-- on-device reader then either leaves it empty or invents one (one 3.2 fl oz
-- bottle came back as 12 FL OZ, 8.4 FL OZ, 500ML, 6.4 OZ and 100 ML), while the
-- product name and variant were read correctly every time. No bottle, box or
-- bag could ever update a count.
--
-- What changes: an observation with no size is no longer rejected outright. It
-- still has to match exactly one of THIS organization's products by display
-- name, canonical name or approved alias, exactly as before, and an ambiguous
-- match is still refused. What does not change: a reading with no size can
-- never create a product; it is left for review as `product_size_unreadable`.
--
-- The function body below is otherwise identical to
-- 20260903032843_camera_semantic_product_gate.sql. Forward-only: to undo, ship
-- a new migration restoring the removed clause.

create or replace function public.apply_semantic_camera_result(p_result uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_result public.inference_results%rowtype;
  v_event jsonb;
  v_product jsonb;
  v_policy jsonb;
  v_auto jsonb;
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
  v_vertical public.vertical_t;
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

  -- Lock policy rows: revocation or an opt-out racing this transaction cannot
  -- leave the writer using a stale opt-in. Missing/malformed values are OFF.
  select value into v_auto from public.org_settings
    where organization_id = v_result.organization_id and key = 'vision.auto_apply_enabled' for share;
  select value into v_policy from public.org_settings
    where organization_id = v_result.organization_id and key = 'vision.semantic_accepted_policy' for share;
  if v_auto is distinct from 'true'::jsonb
     or v_policy->>'model_id' is distinct from v_event->>'model_id'
     or v_policy->>'policy_id' is distinct from v_event->>'policy_id'
     or coalesce(v_policy->>'evaluation_receipt_sha256','') !~ '^[a-f0-9]{64}$' then
    update public.inference_results set summary = summary || '{"review_reason":"semantic_policy_not_accepted"}'::jsonb where id = p_result;
    return;
  end if;

  -- The wrapper serializes inventory/catalog writers first. These additional
  -- short locks close identity/alias/redirect insert phantoms, including two
  -- first additions of the same product. No network work runs in this transaction.
  lock table public.item_identifiers, public.org_item_aliases,
    public.canonical_redirects, public.canonical_items in share row exclusive mode;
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

  -- From here to the final receipt every operation must succeed or roll back.
  if v_canonical is null then
    select vertical into strict v_vertical from public.organizations where id = v_result.organization_id;
    insert into public.canonical_items (canonical_name, alt_names, vertical, category, unit_of_measure)
      values (v_label, array[]::text[], v_vertical, 'uncategorized', v_unit) returning id into v_canonical;
  end if;
  if v_item is null then
    insert into public.inventory_items (organization_id, canonical_item_id, display_name,
      room_id, quantity_on_hand, reorder_point, source_breakdown)
      values (v_result.organization_id, v_canonical, v_label, v_result.source_room_id, 0, 0, '{}'::jsonb)
      returning id into v_item;
  end if;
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
