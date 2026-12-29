-- the team approved implementation and this local migration on 2026-10-23: new
-- products should be read and added without preregistration. A fresh, clear addition
-- may establish room stock under the existing autonomous-mode switch. Old Review
-- cards, unclear names/counts, conflicting products and sealed cases still wait.
-- Initial stock is the observed AFTER total, never an invented baseline plus a
-- delta. The canonical, room row, ledger and result receipt commit together.
--
-- Live safety: private helpers, a service-only catalog RPC and replacement
-- function bodies; no table rewrite, backfill, setting change or drift activation.
-- Reversal: restore apply_semantic_camera_result, stock_order_hold and
-- guard_camera_stock_review_epoch from 20261023193000, then drop the six private
-- helpers and resolve_exact_canonical_product below. Revert the web resolver first.
-- Existing product/ledger history is retained, never deleted.
begin;
set local lock_timeout = '10s';

create or replace function public.inventory_product_label_words(p_text text) returns text
language sql immutable strict set search_path = '' as $$
  select pg_catalog.btrim(pg_catalog.regexp_replace(public.camera_product_text(p_text),
    '[^[:alnum:]]+', ' ', 'g'))
$$;
revoke all on function public.inventory_product_label_words(text)
  from public,anon,authenticated,service_role;

-- A manual add can read an older catalog while the camera creates the same
-- product. Recheck exact names under the same catalog lock before inserting.
-- Fuzzy/manual matching stays in its existing resolver; this seam adds no fuzzy
-- authority and writes no tenant data. The camera calls it in its transaction.
create or replace function public.resolve_exact_canonical_product(
  p_name text,p_alt_name text,p_vertical public.vertical_t,p_category text,p_unit text,
  p_expected_catalog jsonb default null)
returns table(id uuid,canonical_name text,alt_names text[],category text,unit_of_measure text)
language plpgsql security definer set search_path = '' as $$
declare candidates uuid[]; canonical_id uuid; expected_catalog jsonb; actual_catalog jsonb;
begin
  if auth.role() is distinct from 'service_role' then raise exception 'forbidden: service role required'; end if;
  if p_vertical is null or coalesce(pg_catalog.length(pg_catalog.btrim(p_name)),0) not between 1 and 200
    or coalesce(public.inventory_product_label_words(p_name),'')=''
    or coalesce(pg_catalog.length(p_alt_name),0)>200
    or coalesce(pg_catalog.length(p_category),0)>120
    or coalesce(pg_catalog.length(pg_catalog.btrim(p_unit)),0) not between 1 and 40 then
    raise exception 'invalid: product identity';
  end if;
  lock table public.canonical_items in share row exclusive mode;
  select array_agg(ci.id) into candidates from public.canonical_items ci where ci.vertical=p_vertical and (
    public.inventory_product_label_words(ci.canonical_name)=public.inventory_product_label_words(p_name)
    or (coalesce(p_alt_name,'')<>'' and public.inventory_product_label_words(ci.canonical_name)=public.inventory_product_label_words(p_alt_name))
    or exists(select 1 from unnest(ci.alt_names) alt where
      public.inventory_product_label_words(alt)=public.inventory_product_label_words(p_name)
      or (coalesce(p_alt_name,'')<>'' and public.inventory_product_label_words(alt)=public.inventory_product_label_words(p_alt_name))));
  if coalesce(cardinality(candidates),0)>1 then raise exception 'conflict: product identity is ambiguous'; end if;
  canonical_id:=candidates[1];
  if canonical_id is null then
    -- A manual caller may have normalized or fuzzy-matched an older catalog.
    -- Do not duplicate that matcher in SQL or insert past a changed snapshot:
    -- ask the caller to reload and run its existing matching rules again.
    if p_expected_catalog is not null then
      if pg_catalog.jsonb_typeof(p_expected_catalog) is distinct from 'array' then
        raise exception 'invalid: catalog snapshot';
      end if;
      -- Sort each snapshot once; scanning the full expected JSON for every row
      -- would hold this global write lock for quadratic work on a large catalog.
      select coalesce(pg_catalog.jsonb_agg(entry order by entry->>'id'),'[]') into expected_catalog
        from pg_catalog.jsonb_array_elements(p_expected_catalog) entry;
      select coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'id',ci.id,'canonical_name',ci.canonical_name,'alt_names',ci.alt_names,
        'category',ci.category,'unit_of_measure',ci.unit_of_measure) order by ci.id),'[]') into actual_catalog
        from public.canonical_items ci where ci.vertical=p_vertical;
      if expected_catalog is distinct from actual_catalog then
        raise exception using errcode='40001',message='catalog changed during product resolution';
      end if;
    end if;
    insert into public.canonical_items(canonical_name,alt_names,vertical,category,unit_of_measure)
      values(pg_catalog.btrim(p_name),case when coalesce(pg_catalog.btrim(p_alt_name),'')='' then '{}'::text[]
        else array[pg_catalog.btrim(p_alt_name)] end,p_vertical,p_category,pg_catalog.btrim(p_unit)) returning canonical_items.id into canonical_id;
  end if;
  return query select ci.id,ci.canonical_name,ci.alt_names,ci.category,ci.unit_of_measure
    from public.canonical_items ci where ci.id=canonical_id;
end $$;
revoke all on function public.resolve_exact_canonical_product(text,text,public.vertical_t,text,text,jsonb)
  from public,anon,authenticated,service_role;
grant execute on function public.resolve_exact_canonical_product(text,text,public.vertical_t,text,text,jsonb) to service_role;

-- Possible identity collisions only, never authority to reuse a canonical.
-- Plural and punctuation drift must ask a person instead of creating a second
-- product. Keep literal label grounding and exact resolution separate.
create or replace function camera_attribution.product_conflict_words(p_text text) returns text
language plpgsql immutable strict set search_path = '' as $$
declare words text[]; word text; normalized text[] := '{}';
begin
  words:=pg_catalog.string_to_array(public.inventory_product_label_words(
    pg_catalog.regexp_replace(pg_catalog.replace(p_text,'&',' and '),'[''’`]', '', 'g')),' ');
  foreach word in array words loop
    if pg_catalog.length(word)>3 then
      if word ~ '[^aeiou]ies$' then word:=pg_catalog.left(word,-3)||'y';
      elsif word ~ '(ses|xes|zes|ches|shes)$' then word:=pg_catalog.left(word,-2);
      elsif word !~ '(ss|us|is)$' and word ~ 's$' then word:=pg_catalog.left(word,-1);
      end if;
    end if;
    normalized:=pg_catalog.array_append(normalized,word);
  end loop;
  return pg_catalog.array_to_string(normalized,' ');
end $$;
revoke all on function camera_attribution.product_conflict_words(text)
  from public,anon,authenticated,service_role;

-- Pure label grounding. A model field is not independent evidence for itself.
-- Every nonempty identity component must actually occur in observed label text.
create or replace function camera_attribution.grounded_new_product_label(p_summary jsonb) returns text
language plpgsql immutable set search_path = '' as $$
declare p jsonb := p_summary->'semantic'->'product'; observed text; component text; label text;
begin
  if p_summary->'observed_label'->'identity_readable' is distinct from 'true'::jsonb
    or pg_catalog.jsonb_typeof(p_summary->'observed_label'->'visible_text') is distinct from 'string'
    or pg_catalog.length(p_summary->'observed_label'->>'visible_text') not between 1 and 1200
    or pg_catalog.jsonb_typeof(p) is distinct from 'object' then return null; end if;
  observed := public.inventory_product_label_words(p_summary->'observed_label'->>'visible_text');
  if observed='' or coalesce(public.inventory_product_label_words(p->>'name'),'')=''
    or public.camera_product_text(p->>'name')=public.camera_product_text(p->>'brand') then return null; end if;
  foreach component in array array[p->>'brand',p->>'name',p->>'variant',p->>'size'] loop
    component := public.inventory_product_label_words(component);
    if component is null then return null; end if;
    if component<>'' and pg_catalog.strpos(' '||observed||' ',' '||component||' ')=0 then return null; end if;
  end loop;
  label := pg_catalog.concat_ws(' ',nullif(pg_catalog.btrim(p->>'brand'),''),
    pg_catalog.btrim(p->>'name'),nullif(pg_catalog.btrim(p->>'variant'),''),nullif(pg_catalog.btrim(p->>'size'),''));
  if pg_catalog.length(label) not between 1 and 200 then return null; end if;
  return label;
end $$;
revoke all on function camera_attribution.grounded_new_product_label(jsonb)
  from public,anon,authenticated,service_role;

-- A short/full name pair is a possible duplicate, not authority to merge or
-- create. Distinct, fully read variants need not contain each other's words.
create or replace function camera_attribution.product_labels_overlap(
  p_left text,p_left_brand text,p_right text,p_right_brand text) returns boolean
language plpgsql immutable set search_path = '' as $$
declare a text[]; b text[]; left_brand text[]; right_brand text[]; brands text[];
begin
  a:=pg_catalog.string_to_array(coalesce(camera_attribution.product_conflict_words(p_left),''),' ');
  b:=pg_catalog.string_to_array(coalesce(camera_attribution.product_conflict_words(p_right),''),' ');
  if cardinality(a)=0 or cardinality(b)=0 then return false; end if;
  if a @> b or b @> a then return true; end if;
  left_brand:=pg_catalog.string_to_array(coalesce(camera_attribution.product_conflict_words(p_left_brand),''),' ');
  right_brand:=pg_catalog.string_to_array(coalesce(camera_attribution.product_conflict_words(p_right_brand),''),' ');
  if cardinality(left_brand)>0 and cardinality(right_brand)>0 and not (left_brand && right_brand) then return false; end if;
  brands:=left_brand||right_brand;
  select coalesce(array_agg(w),'{}') into a from unnest(a) w where not (w=any(brands));
  select coalesce(array_agg(w),'{}') into b from unnest(b) w where not (w=any(brands));
  -- A missing brand may explain the name difference. Sharing a product word is
  -- enough to ask a person, never enough to merge the rows automatically.
  return cardinality(a)>0 and cardinality(b)>0 and (a @> b or b @> a
    or ((cardinality(left_brand)=0 or cardinality(right_brand)=0) and a && b));
end
$$;
revoke all on function camera_attribution.product_labels_overlap(text,text,text,text)
  from public,anon,authenticated,service_role;

-- The initial-count receipt must be backed by this exact new row and its sole
-- camera ledger entry. A stamp alone cannot exempt existing stock from ordering.
create or replace function camera_attribution.is_new_product_creation(p_result uuid,p_item uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists(select 1 from public.inference_results r
    join public.inventory_items ii on ii.id=p_item and ii.organization_id=r.organization_id
      and ii.room_id=r.source_room_id and ii.removed_at is null
    join public.inventory_changes ic on ic.inference_result_id=r.id and ic.inventory_item_id=ii.id
      and ic.organization_id=r.organization_id and ic.source='camera' and ic.created_by is null
    where r.id=p_result and r.summary->'receipt'->>'acceptance'='autonomous_new_product'
      and r.summary->'receipt'->>'inventory_item_id'=ii.id::text
      and r.summary->'receipt'->>'canonical_item_id'=ii.canonical_item_id::text
      and r.summary->'receipt'->>'change_id'=ic.id::text
      and r.summary->'receipt'->'initial_quantity'=r.summary->'quantity_evidence'->'after'
      and r.summary->'semantic'->>'direction'='added'
      and camera_attribution.valid_stock_quantity(r.summary)
      and r.summary->'quantity_evidence'->'after'=pg_catalog.to_jsonb(ic.quantity_delta)
      and ii.quantity_on_hand=ic.quantity_delta and ic.quantity_delta>0
      and ii.created_at=ic.created_at
      and (select count(*) from public.inventory_changes own where own.inference_result_id=r.id)=1)
$$;
revoke all on function camera_attribution.is_new_product_creation(uuid,uuid)
  from public,anon,authenticated,service_role;

-- Called only inside the existing ingestion gate, after it locks and verifies
-- the tenant, agent, camera, room and watched area. No user identity is spoofed.
create or replace function camera_attribution.add_new_camera_product(p_result uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare r public.inference_results%rowtype; p jsonb; selection jsonb; catalog jsonb;
  auto_setting jsonb; policy jsonb; accepted_at timestamptz; seen_at timestamptz;
  label text; unit_word text; canonical_id uuid; candidates uuid[]; redirected uuid;
  visited uuid[] := '{}'; item_id uuid; change_id uuid; after_count integer; v_vertical public.vertical_t;
begin
  select * into strict r from public.inference_results where id=p_result for update;
  if r.status is distinct from 'needs_review' then return; end if;
  select value into auto_setting from public.org_settings where organization_id=r.organization_id
    and key='vision.auto_apply_enabled' for share;
  select value into policy from public.org_settings where organization_id=r.organization_id
    and key='vision.semantic_accepted_policy' for share;
  if auto_setting is distinct from 'true'::jsonb or policy->>'mode' is distinct from 'autonomous'
    or camera_attribution.autonomy_halted() then return; end if;
  begin accepted_at := (policy->>'accepted_at')::timestamptz;
  exception when invalid_datetime_format or datetime_field_overflow then return; end;
  seen_at := least(r.captured_at,r.created_at);
  if accepted_at is null or seen_at<accepted_at or seen_at<now()-interval '10 minutes'
    or r.captured_at>clock_timestamp()+interval '1 minute' then return; end if;
  p := r.summary->'semantic'->'product';
  if r.summary->'semantic'->>'direction' is distinct from 'added'
    or not camera_attribution.valid_stock_quantity(r.summary) then return; end if;
  if r.summary->'quantity_evidence'->'before' is null or r.summary->'quantity_evidence'->'before'='null'::jsonb
    or r.summary->'quantity_evidence'->'after' is null or r.summary->'quantity_evidence'->'after'='null'::jsonb then
    update public.inference_results set summary=summary||'{"review_reason":"stock_count_unobserved"}' where id=p_result;
    return;
  end if;
  unit_word := p->>'package_type';
  if r.summary->'quantity_evidence'->>'kind'='individual' and unit_word in ('bag','box','carton','packet') then return; end if;
  label := camera_attribution.grounded_new_product_label(r.summary);
  if label is null then
    update public.inference_results set summary=summary||'{"review_reason":"product_identity_unreviewed"}' where id=p_result;
    return;
  end if;
  selection := r.summary->'catalog_selection';
  if pg_catalog.jsonb_typeof(selection) is distinct from 'object' then return; end if;
  if (select count(*) from pg_catalog.jsonb_object_keys(selection))<>4
    or selection->>'contract' is distinct from 'room-catalog-v1'
    or selection->>'status' is distinct from 'not_listed'
    or selection->'inventory_item_id' is distinct from 'null'::jsonb then return; end if;
  catalog := camera_attribution.room_product_catalog(r.organization_id,r.source_room_id);
  if catalog->'truncated' is distinct from 'false'::jsonb
    or catalog->>'snapshot_id' is distinct from selection->>'snapshot_id' then return; end if;
  if exists(select 1 from public.inference_results earlier where earlier.organization_id=r.organization_id
    and earlier.source_room_id=r.source_room_id and earlier.id<>r.id
    and earlier.monitoring_config_revision=r.monitoring_config_revision
    and earlier.status in ('pending','needs_review') and least(earlier.captured_at,earlier.created_at)<seen_at
    and earlier.summary->'catalog_selection'->>'status' is distinct from 'matched') then
    update public.inference_results set summary=summary||'{"review_reason":"earlier_movement_unresolved"}' where id=p_result;
    return;
  end if;
  if exists(select 1 from public.inventory_items ii where ii.organization_id=r.organization_id
      and ii.room_id=r.source_room_id and (ii.created_at>seen_at or ii.removed_at>seen_at))
    or exists(select 1 from public.scan_commits sc where sc.organization_id=r.organization_id
      and sc.room_id=r.source_room_id and sc.created_at>seen_at) then
    update public.inference_results set summary=summary||'{"review_reason":"stock_changed_after_observation"}' where id=p_result;
    return;
  end if;

  -- Same lock order as the accepted semantic writer. All decisions precede the
  -- first insert, and the outer inventory lock serializes concurrent room adds.
  lock table public.item_identifiers,public.org_item_aliases,public.canonical_redirects,
    public.canonical_items in share row exclusive mode;
  select o.vertical into strict v_vertical from public.organizations o where o.id=r.organization_id;
  select array_agg(distinct choice.id) into candidates from (
    select ci.id from public.canonical_items ci where ci.vertical=v_vertical
      and (public.inventory_product_label_words(ci.canonical_name)=public.inventory_product_label_words(label)
        or exists(select 1 from unnest(ci.alt_names) alt
          where public.inventory_product_label_words(alt)=public.inventory_product_label_words(label)))
    union all
    select ii.canonical_item_id from public.inventory_items ii where ii.organization_id=r.organization_id
      and public.inventory_product_label_words(ii.display_name)=public.inventory_product_label_words(label)
    union all
    select a.canonical_item_id from public.org_item_aliases a where a.organization_id=r.organization_id
      and public.inventory_product_label_words(a.alias)=public.inventory_product_label_words(label)
  ) choice where choice.id is not null;
  if coalesce(cardinality(candidates),0)>1 then
    update public.inference_results set summary=summary||'{"review_reason":"product_identity_ambiguous"}' where id=p_result;
    return;
  end if;
  canonical_id := candidates[1];
  if canonical_id is null and exists(select 1 from public.canonical_items ci where ci.vertical=v_vertical and (
    camera_attribution.product_conflict_words(ci.canonical_name)=camera_attribution.product_conflict_words(label)
    or exists(select 1 from unnest(ci.alt_names) alt
      where camera_attribution.product_conflict_words(alt)=camera_attribution.product_conflict_words(label)))) then
    update public.inference_results set summary=summary||'{"review_reason":"product_identity_ambiguous"}' where id=p_result;
    return;
  end if;
  while canonical_id is not null loop
    if canonical_id=any(visited) or cardinality(visited)>=16 then return; end if;
    visited:=array_append(visited,canonical_id);
    select cr.to_canonical_item_id into redirected from public.canonical_redirects cr
      where cr.organization_id=r.organization_id and cr.from_canonical_item_id=canonical_id;
    exit when redirected is null;
    canonical_id:=redirected;
  end loop;
  if canonical_id is not null and not exists(select 1 from public.canonical_items ci where ci.id=canonical_id
    and camera_attribution.camera_unit_key(ci.unit_of_measure)=camera_attribution.camera_unit_key(unit_word)) then return; end if;
  -- Never merge an unmatched reading into an existing row, resurrect a removed
  -- item, or mint a fuller name beside an organization's shorter name.
  if exists(select 1 from public.inventory_items ii left join public.canonical_items ci on ci.id=ii.canonical_item_id
    where ii.organization_id=r.organization_id and (
      (ii.room_id=r.source_room_id and ii.canonical_item_id=canonical_id)
      or ((canonical_id is null or ii.canonical_item_id is distinct from canonical_id) and (
        camera_attribution.product_labels_overlap(ii.display_name,ii.brand,label,p->>'brand')
        or camera_attribution.product_labels_overlap(ci.canonical_name,ii.brand,label,p->>'brand')
        or exists(select 1 from unnest(ci.alt_names) alt
          where camera_attribution.product_labels_overlap(alt,ii.brand,label,p->>'brand'))
        or exists(select 1 from public.org_item_aliases a where a.organization_id=r.organization_id
          and a.canonical_item_id=ii.canonical_item_id
          and camera_attribution.product_labels_overlap(a.alias,ii.brand,label,p->>'brand')))))) then
    update public.inference_results set summary=summary||'{"review_reason":"product_identity_ambiguous"}' where id=p_result;
    return;
  end if;
  after_count := (r.summary->'quantity_evidence'->>'after')::integer;
  if after_count<=0 then return; end if;
  if canonical_id is null then
    select resolved.id into strict canonical_id from public.resolve_exact_canonical_product(
      label,null,v_vertical,'uncategorized',unit_word) resolved;
  end if;
  insert into public.inventory_items(organization_id,canonical_item_id,display_name,brand,unit,
    room_id,quantity_on_hand,reorder_point,source_breakdown)
    values(r.organization_id,canonical_id,label,nullif(p->>'brand',''),unit_word,r.source_room_id,0,0,'{}') returning id into item_id;
  change_id := public.apply_inventory_change(r.organization_id,item_id,after_count,'camera',null::uuid,
    pg_catalog.jsonb_build_object('kind','counted_camera_verified','inference_result_id',p_result,'camera_id',r.camera_id,
      'quantity_basis','package_count','unit',unit_word,'model_id',r.summary->'semantic'->>'model_id',
      'policy_id',r.summary->'semantic'->>'policy_id','acceptance','autonomous_new_product','initial_quantity',after_count)::text,null::uuid);
  update public.inventory_changes set inference_result_id=p_result where id=change_id;
  -- Publish the proof within this transaction before the final status trigger
  -- reads it. No observer can see a partial receipt or partial stock write.
  update public.inference_results set summary=(summary-'review_reason')||pg_catalog.jsonb_build_object('receipt',
    pg_catalog.jsonb_build_object('inventory_item_id',item_id,'canonical_item_id',canonical_id,'change_id',change_id,
      'acceptance','autonomous_new_product','initial_quantity',after_count)) where id=p_result;
  update public.inference_results set status='approved',pending_deltas='[]',
    deltas=pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('inventory_item_id',item_id,
      'class_name',label,'quantity',after_count,'quantity_basis','package_count','unit_name',unit_word)) where id=p_result;
end $$;
revoke all on function camera_attribution.add_new_camera_product(uuid)
  from public,anon,authenticated,service_role;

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
  -- The row this reading just created is its own initial baseline, not a later count.
  if camera_attribution.is_new_product_creation(p_result,p_item) then v_created:=v_seen; end if;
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
    -- Only a first processing can establish an unseen product. Retrying a held
    -- Review card after an opt-in never turns old observations into new stock.
    if v_item is null and v_result.summary ? 'quantity_evidence'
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
      if new.summary->'receipt'->>'acceptance'='autonomous_new_product' and (
        new.reviewed_by is not null or camera_attribution.autonomy_halted()
        or not exists(select 1 from public.org_settings s where s.organization_id=new.organization_id
          and s.key='vision.auto_apply_enabled' and s.value='true'::jsonb)
        or not exists(select 1 from public.org_settings s where s.organization_id=new.organization_id
          and s.key='vision.semantic_accepted_policy' and s.value->>'mode'='autonomous')
        or (select count(*) from public.inventory_changes ic where ic.inference_result_id=new.id)<>1
      ) then raise exception 'conflict: automatic new product is not authorized'; end if;
      for v_item in select distinct inventory_item_id from public.inventory_changes
        where inference_result_id=new.id and organization_id=new.organization_id loop
        if new.summary->'receipt'->>'acceptance'='autonomous_new_product'
          and not camera_attribution.is_new_product_creation(new.id,v_item) then
          raise exception 'conflict: invalid new product initial count';
        end if;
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


commit;
