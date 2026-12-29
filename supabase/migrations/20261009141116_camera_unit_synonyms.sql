-- M13 (D2, D3, D23): units read through true synonyms only (camera_unit_key, below), a
-- summary.catalog_suggestion stamp saying why a catalog choice is or is not suggested, and
-- no alias learned from a one-tap confirmation. Reversible: restore both functions from
-- 20261006155026 and 20260818211627, drop camera_unit_key. No rewrite, backfill or grant.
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
          -- The outer gate holds inventory still; approval later re-checks the
          -- selected row and count under its own locks. No catalog is written.
          select ii.id into v_item from public.inventory_items ii
            join public.canonical_items ci on ci.id=ii.canonical_item_id
            where ii.id=(v_selection->>'inventory_item_id')::uuid
              and ii.organization_id=v_result.organization_id and ii.room_id=v_result.source_room_id
              and ii.removed_at is null
              and camera_attribution.camera_unit_key(ci.unit_of_measure)=v_unit
              and (nullif(pg_catalog.btrim(ii.unit),'') is null
                or camera_attribution.camera_unit_key(ii.unit)=camera_attribution.camera_unit_key(ci.unit_of_measure))
              and ii.quantity_on_hand::bigint+v_delta::bigint between 0 and 2147483647
              and exists(select 1 from pg_catalog.jsonb_array_elements(v_catalog->'items') entry
                where entry->>'inventory_item_id'=ii.id::text)
              and not exists(select 1 from public.inventory_items other
                where other.organization_id=ii.organization_id and other.room_id=ii.room_id
                  and other.canonical_item_id=ii.canonical_item_id and other.removed_at is null and other.id<>ii.id);
        end if;
      end if;
    end if;
    -- The stamp records why the choice is or is not a one-tap suggestion. A
    -- review decision clears pending_deltas but keeps summary, so it outlives it.
    update public.inference_results set
      pending_deltas=pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
        'source_index',0,'class_name',v_label,'quantity',v_delta,'quantity_basis','package_count','unit_name',v_unit)
        || case when v_item is null then '{}'::jsonb
          else pg_catalog.jsonb_build_object('suggested_inventory_item_id',v_item) end),
      summary=summary || '{"review_reason":"semantic_policy_not_accepted"}'::jsonb
        || pg_catalog.jsonb_build_object('catalog_suggestion',pg_catalog.jsonb_build_object(
          'suggested_inventory_item_id',v_item,'reason',case when v_item is not null then 'survived'
            when v_catalog is null then 'not_matched'
            when v_catalog->>'snapshot_id' = v_selection->>'snapshot_id'
              and v_catalog->'truncated' = 'false'::jsonb then 'row_gate_failed'
            else 'snapshot_changed_or_truncated' end))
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
      and camera_attribution.camera_unit_key(unit_of_measure) = v_unit) then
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

-- A unit as the camera gate compares it: camera_product_text, then only the true
-- synonyms of the camera's eight package types (D2). case, pack and every other unit
-- the camera cannot report stay as they are, and canonical each still matches only an
-- observed each (D3). The automatic branch above keeps comparing camera_product_text.
-- Mirrored by agent/scripts/reviewer_scorecard.py (unit rule synonyms-v1) and pinned
-- by supabase/tests/camera_unit_gate_cases.test.sql, generated from the shared cases.
create function camera_attribution.camera_unit_key(p_unit text)
returns text language sql immutable strict set search_path = '' as $$
  select case
      when k.unit in ('ea','unit','units','pc','pcs','piece','pieces') then 'each'
      when k.unit in ('bottles','btl','btls') then 'bottle'
      when k.unit in ('boxes','bx') then 'box'
      when k.unit in ('cans') then 'can'
      when k.unit in ('cartons','ctn') then 'carton'
      when k.unit in ('jars') then 'jar'
      when k.unit in ('bags') then 'bag'
      when k.unit in ('packets','pkt','pkts') then 'packet'
      else k.unit end
  from (select public.camera_product_text(p_unit) as unit) k
$$;
revoke all on function camera_attribution.camera_unit_key(text)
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
begin
  if public.role_has_capability(auth.uid(), 'vision.accept') is not true then
    raise exception 'forbidden: capability';
  end if;

  select ir.camera_id, ir.source_room_id, ir.status, ir.pending_deltas
    into v_camera, v_room, v_status_existing, v_pending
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

  -- Keep the existing reviewer-learning loop for retained detections. A
  -- reviewer-added row has no model label to learn, so it is skipped.
  for v_d in
    select value
      from jsonb_array_elements(p_items)
     where jsonb_typeof(value->'source_index') <> 'null'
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
    -- Confirming the suggested row in one tap teaches nothing: nobody chose or
    -- named that item, and the first alias for a label wins for good.
    if v_item::text = lower(v_original->>'suggested_inventory_item_id') then
      continue;
    end if;
    v_class := nullif(btrim(v_original->>'class_name'), '');
    if v_class is null then
      continue;
    end if;
    select ii.canonical_item_id
      into v_canonical
      from public.inventory_items ii
     where ii.id = v_item and ii.organization_id = v_org;
    if v_canonical is null then
      continue;
    end if;
    insert into public.org_item_aliases
      (organization_id, canonical_item_id, alias, source, created_by)
    values (v_org, v_canonical, v_class, 'camera_review', auth.uid())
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
commit;
