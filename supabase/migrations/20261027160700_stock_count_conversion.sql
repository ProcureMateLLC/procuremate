-- PM-673 forward fix for exact integer count JSON and post-recount mapping epochs.
begin;
create or replace function public.commit_pos_source_v1(p_connection uuid,p_token uuid,p_intake uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare c public.source_connections; si public.source_intake; prev public.source_intake; s jsonb; old jsonb;
 l jsonb; lines jsonb:='[]'; m public.pos_product_mappings; a public.stock_authorities; i public.inventory_items;
 v_observation uuid; seq numeric; prior_seq numeric; qty numeric; prior_qty numeric; delta integer;
 at_time timestamptz; v_change uuid; effects jsonb:='[]'; reason text; result jsonb;
begin
 c:=public.source_assert_worker_v1(p_connection,p_token);
 if c.purpose<>'pos' or c.status<>'active' or c.provider not in ('clover','square') or not c.own_analytics then
  raise exception 'forbidden: Authorized POS source required' using errcode='42501'; end if;
 select * into si from public.source_intake where id=p_intake and connection_id=c.id and organization_id=c.organization_id for update;
 if not found then raise exception 'forbidden: POS intake unavailable' using errcode='42501'; end if;
 if si.state='complete' and si.receipt->>'version'='stock-source-v1' then return si.receipt; end if;
 if si.state<>'processing' or si.lease_token is distinct from p_token or si.lease_until<=clock_timestamp() then
  raise exception 'forbidden: POS claim expired' using errcode='42501'; end if;
 s:=si.payload;
 if s->>'version' is distinct from 'pos-shadow-v1' or si.object_id is distinct from (s->>'kind')||':'||(s->>'objectId')
  or si.revision is distinct from s->'revision'->>'id' or si.effective_at is distinct from (s->>'occurredAt')::timestamptz then
  raise exception 'invalid: POS source revision does not match its intake' using errcode='22023'; end if;
 -- Strip untrusted authority declarations. Only persisted human mappings hydrate the observation.
 for l in select value from jsonb_array_elements(s->'lines') loop
  l:=l||jsonb_build_object('mapping',null,'authority',null);
  select * into m from public.pos_product_mappings where connection_id=c.id and catalog_id=l->>'catalogItemId' and variant_key=l->>'variantKey';
  if found then
   select * into i from public.inventory_items where id=m.inventory_item_id and organization_id=c.organization_id and removed_at is null;
   if found and i.unit=m.to_unit then
    l:=l||jsonb_build_object('mapping',jsonb_build_object('catalogItemId',m.catalog_id,'variantKey',m.variant_key,
      'inventoryItemId',i.id,'productId',i.canonical_item_id,'roomId',i.room_id,'version',m.version,'verifiedBy',m.verified_by,
      'conversion',jsonb_build_object('fromUnit',m.from_unit,'toUnit',m.to_unit,'numerator',m.numerator::text,'denominator',m.denominator::text,'evidenceId',m.version)));
   end if;
  end if;
  select * into a from public.stock_authorities where inventory_item_id=m.inventory_item_id and anchor_at is not null;
  if found then
   l:=l||jsonb_build_object('authority',jsonb_build_object('mode',a.mode,'productId',a.product_id,'roomId',a.room_id,'mappingVersion',a.mapping_version,
    'anchor',jsonb_build_object('quantity',a.anchor_quantity::text,'asOf',a.anchor_at,'providerWatermark',a.anchor_watermark,'verifiedBy',a.verified_by,'evidenceId',a.anchor_evidence)));
  end if;
  lines:=lines||jsonb_build_array(l);
 end loop;
 s:=s||jsonb_build_object('lines',lines,'eligibility',jsonb_build_object('ownAnalytics',c.own_analytics and coalesce((s->'eligibility'->>'ownAnalytics')::boolean,false),
   'ownPersonalization',c.own_personalization and coalesce((s->'eligibility'->>'ownPersonalization')::boolean,false),'crossOrg',false,'modelTraining',false));
 -- Existing validation and shadow history are reused; its direct application grant is removed below.
 v_observation:=public.record_pos_shadow_v1(c.organization_id,c.provider,c.id,si.id,s);
 seq:=(s->'revision'->>'sequence')::numeric; at_time:=si.effective_at;
 select * into prev from public.source_intake where connection_id=c.id and object_id=si.object_id and id<>si.id
   and state='complete' and receipt->>'version'='stock-source-v1'
   order by (payload->'revision'->>'sequence')::numeric desc nulls last limit 1;
 prior_seq:=(prev.payload->'revision'->>'sequence')::numeric;
 if seq is null then reason:='revision_order_unknown';
 elsif prev.id is not null and (prior_seq is null or seq=prior_seq) then reason:='revision_conflict';
 elsif prev.id is not null and seq<prior_seq then reason:='older_revision';
 elsif s->'eligibility'->'ownAnalytics' is distinct from 'true'::jsonb then reason:='source_rights';
 elsif at_time is null or not isfinite(at_time) or at_time>clock_timestamp() then reason:='event_time_unknown';
 elsif prev.id is not null and s->>'kind'<>'maintained_count' and at_time is distinct from prev.effective_at then reason:='event_time_changed';
 end if;
 if reason is null and exists(select 1 from public.source_intake where connection_id=c.id and object_id=si.object_id and id<>si.id and state='review') then
  reason:='unresolved_prior_revision';
 end if;
 if reason is null then
  -- Item lock order is deterministic for competing multi-line objects.
  perform ii.id from public.inventory_items ii join public.pos_product_mappings mm on mm.inventory_item_id=ii.id
   where mm.connection_id=c.id and exists(select 1 from jsonb_array_elements(lines) x where x->>'catalogItemId'=mm.catalog_id and x->>'variantKey'=mm.variant_key)
   order by ii.id for update of ii;
  for l in select value from jsonb_array_elements(lines) loop
   v_change:=null;
   select * into m from public.pos_product_mappings where connection_id=c.id and catalog_id=l->>'catalogItemId' and variant_key=l->>'variantKey';
   select * into a from public.stock_authorities where inventory_item_id=m.inventory_item_id for update;
   if a.inventory_item_id is null or a.anchor_at is null then continue; end if;
   if a.connection_id<>c.id or a.state<>'live' then continue; end if;
   if s->>'kind'='financial_refund' then continue; end if;
   if at_time<=a.anchor_at then continue; end if;
   select * into i from public.inventory_items where id=m.inventory_item_id and organization_id=c.organization_id;
   if a.mapping_version<>m.version or i.unit<>m.to_unit or l->>'unit' is distinct from m.from_unit
     or l->>'unsupported' is not null or coalesce(l->>'quantity'!~'^(0|[1-9][0-9]{0,37})$',true)
     or i.removed_at is not null then reason:='mapping_or_unit_changed'; exit; end if;
   qty:=(l->>'quantity')::numeric*m.numerator/m.denominator;
   if qty<>trunc(qty) or qty>2147483647 then reason:='unsupported_quantity'; exit; end if;
   select value into old from jsonb_array_elements(coalesce(prev.payload->'lines','[]')) where value->>'id'=l->>'id';
   if old is not null and (s->>'kind'<>'maintained_count' or prev.effective_at>a.anchor_at) and (old->>'catalogItemId' is distinct from l->>'catalogItemId' or old->>'variantKey' is distinct from l->>'variantKey'
     or old->>'unit' is distinct from l->>'unit') then reason:='revision_identity_changed'; exit; end if;
   prior_qty:=case when old is null then 0 else (old->>'quantity')::numeric*m.numerator/m.denominator end;
   if s->>'state'='voided' or (s->>'kind'<>'maintained_count' and qty<prior_qty) then reason:='physical_revision_review'; exit; end if;
   if a.mode='movement_derived' then
    if s->>'kind'='maintained_count' then
     if qty<>i.quantity_on_hand then reason:='count_discrepancy'; exit; end if;
     continue;
    end if;
    if s->>'kind' not in ('sale','physical_return') then reason:='unsupported_effect'; exit; end if;
    delta:=(qty-prior_qty)::integer*case when s->>'kind'='sale' then -1 else 1 end;
   else
    if s->>'kind'<>'maintained_count' then continue; end if;
    if exists(select 1 from public.inventory_changes where inventory_item_id=i.id and coalesce(source_effective_at,created_at)>at_time) then
     reason:='count_predates_stock_change'; exit; end if;
    delta:=qty::integer-i.quantity_on_hand;
   end if;
   if i.quantity_on_hand+delta<0 then reason:='stock_deficit'; exit; end if;
   effects:=effects||jsonb_build_array(jsonb_build_object('itemId',i.id,'delta',delta,'quantity',qty::integer,'lineId',l->>'id','mode',a.mode));
  end loop;
  -- A removed line in a newer snapshot is not proof of a physical return.
  if prev.id is not null and exists(select 1 from jsonb_array_elements(prev.payload->'lines') prior_line
    where not exists(select 1 from jsonb_array_elements(lines) now_line where now_line->>'id'=prior_line->>'id')) then reason:='removed_line_review'; end if;
 end if;
 if reason is null and exists(select 1 from jsonb_array_elements(effects) effect
   join public.inventory_items ii on ii.id=(effect->>'itemId')::uuid
   group by ii.id,ii.quantity_on_hand having ii.quantity_on_hand+sum((effect->>'delta')::integer)<0) then reason:='stock_deficit'; end if;
 if reason is not null then effects:='[]'; end if;
 for l in select value from jsonb_array_elements(effects) loop
  v_change:=stock_authority.write_change((l->>'itemId')::uuid,(l->>'delta')::integer,
   case when s->>'kind'='sale' then 'manual'::public.inventory_change_source_t
     when s->>'kind'='physical_return' then 'customer_return'::public.inventory_change_source_t else 'correction'::public.inventory_change_source_t end,
   at_time,jsonb_build_object('kind',s->>'kind','intakeId',si.id,'lineId',l->>'lineId','connectionId',c.id),c.operator_id);
  if l->>'mode'='upstream_count_reconciled' then
   update public.stock_authorities set anchor_at=at_time,anchor_quantity=(l->>'quantity')::integer,anchor_evidence=si.id,
     anchor_watermark=si.revision,revision=revision+1,updated_at=clock_timestamp() where inventory_item_id=(l->>'itemId')::uuid;
  end if;
 end loop;
 result:=jsonb_build_object('version','stock-source-v1','observationId',v_observation,'effects',effects,'reviewReason',reason);
 update public.source_intake set state=case when reason is null or reason='older_revision' then 'complete' else 'review' end,
  receipt=result,completed_at=clock_timestamp(),lease_token=null,lease_until=null where id=si.id;
 return result;
end $$;
commit;
