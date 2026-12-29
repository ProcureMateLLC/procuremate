-- Correct the off-list status consumed by automatic new-product intake.
-- The validated room-catalog-v1 camera transport emits not_on_list; the original
-- helper expected not_listed, a value produced only by its SQL fixtures. Clear
-- new products therefore stayed in Review even with automatic mode enabled.
-- All identity, quantity, tenant, freshness, opt-in and stock gates are unchanged.
-- Live safety: replace one private function; no table rewrite, grants or backfill.
-- Reversal: restore add_new_camera_product from 20261024010000 in a new forward
-- migration (new additions would again stay in Review). Keep existing stock/history.
begin;
set local lock_timeout = '10s';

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
    or selection->>'status' is distinct from 'not_on_list'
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

notify pgrst, 'reload schema';
commit;
