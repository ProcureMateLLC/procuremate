-- PM-673 forward hardening; preserves the already-applied authority migration.
begin;
create or replace function public.set_pos_product_mapping_v1(p_input jsonb) returns uuid
language plpgsql security definer set search_path='' as $$
declare o uuid:=stock_authority.require_operator(); c public.source_connections; i public.inventory_items;
 m public.pos_product_mappings; n numeric; d numeric;
begin
 c:=public.source_assert_operator_v1((p_input->>'connectionId')::uuid);
 if c.purpose<>'pos' or c.status not in ('active','paused','pending') or not c.own_analytics then
  raise exception 'forbidden: POS connection unavailable' using errcode='42501'; end if;
 if jsonb_typeof(p_input) is distinct from 'object' or p_input-array['connectionId','itemId','catalogId','variantKey','fromUnit','numerator','denominator','evidence']<>'{}'::jsonb
   or not(p_input ?& array['connectionId','itemId','catalogId','variantKey','fromUnit','numerator','denominator','evidence'])
   or p_input->>'numerator'!~'^[1-9][0-9]{0,37}$' or p_input->>'denominator'!~'^[1-9][0-9]{0,37}$' then
  raise exception 'invalid: Exact product and rational conversion required' using errcode='22023'; end if;
 n:=(p_input->>'numerator')::numeric; d:=(p_input->>'denominator')::numeric;
 select * into i from public.inventory_items where id=(p_input->>'itemId')::uuid and organization_id=o and removed_at is null for update;
 if not found or i.canonical_item_id is null or i.room_id is null or nullif(i.unit,'') is null then
  raise exception 'forbidden: Verify this product and its stock unit' using errcode='42501'; end if;
 if exists(select 1 from public.stock_authorities where inventory_item_id=i.id and anchor_at is not null) then
  raise exception 'conflict: An activated mapping requires reconciliation before replacement' using errcode='23505'; end if;
 select * into m from public.pos_product_mappings where connection_id=c.id and catalog_id=p_input->>'catalogId' and variant_key=p_input->>'variantKey';
 if found then
  if m.inventory_item_id=i.id and m.from_unit=p_input->>'fromUnit' and m.to_unit=i.unit and m.numerator=n and m.denominator=d then return m.version; end if;
  raise exception 'conflict: Review the existing exact mapping before replacement' using errcode='23505';
 end if;
 insert into public.pos_product_mappings(connection_id,organization_id,inventory_item_id,catalog_id,variant_key,from_unit,to_unit,numerator,denominator,verified_by,evidence)
 values(c.id,o,i.id,p_input->>'catalogId',p_input->>'variantKey',p_input->>'fromUnit',i.unit,n,d,auth.uid(),p_input->>'evidence') returning version into m.version;
 return m.version;
end $$;
create or replace function public.control_stock_authority_v1(p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare o uuid:=stock_authority.require_operator(); c public.source_connections; i public.inventory_items; m public.pos_product_mappings;
 a public.stock_authorities; v_request uuid:=(p_input->>'requestId')::uuid; v_action text:=p_input->>'action';
 h text:=encode(extensions.digest(p_input::text,'sha256'),'hex'); previous stock_authority.commands;
 q integer; at_time timestamptz; v_change uuid; result jsonb;
begin
 if jsonb_typeof(p_input) is distinct from 'object' or v_request is null or coalesce(v_action not in ('shadow','activate','pause','recount','non_sale'),true)
   or p_input-array['requestId','action','connectionId','itemId','mode','quantity','asOf','watermark','evidence','kind','independentRemoval']<>'{}'::jsonb then
  raise exception 'invalid: Stock command required' using errcode='22023'; end if;
 perform pg_advisory_xact_lock(hashtextextended(o::text||v_request::text,673));
 select * into previous from stock_authority.commands where organization_id=o and request_id=v_request;
 if found then
  if previous.payload_hash<>h then raise exception 'conflict: Stock request changed' using errcode='23505'; end if;
  return previous.receipt;
 end if;
 c:=public.source_assert_operator_v1((p_input->>'connectionId')::uuid);
 if c.purpose<>'pos' or not c.own_analytics then raise exception 'forbidden: POS source rights required' using errcode='42501'; end if;
 select * into i from public.inventory_items where id=(p_input->>'itemId')::uuid and organization_id=o and removed_at is null for update;
 if not found then raise exception 'forbidden: Stock item unavailable' using errcode='42501'; end if;
 select * into m from public.pos_product_mappings where connection_id=c.id and inventory_item_id=i.id and to_unit=i.unit;
 if not found then raise exception 'conflict: Verify the exact POS product and units first' using errcode='23505'; end if;
 select * into a from public.stock_authorities where inventory_item_id=i.id for update;
 if found and a.connection_id<>c.id then raise exception 'conflict: Another connection owns this stock pool' using errcode='23505'; end if;
 if a.inventory_item_id is null then
  if coalesce(p_input->>'mode' not in ('movement_derived','upstream_count_reconciled'),true) then raise exception 'invalid: Choose stock authority mode' using errcode='22023'; end if;
  insert into public.stock_authorities(inventory_item_id,organization_id,product_id,room_id,connection_id,mode,unit,mapping_version,verified_by)
   values(i.id,o,i.canonical_item_id,i.room_id,c.id,p_input->>'mode',i.unit,m.version,auth.uid()) returning * into a;
 end if;
 if p_input->>'mode' is not null and p_input->>'mode'<>a.mode then raise exception 'conflict: Authority mode changed' using errcode='23505'; end if;
 if v_action='shadow' then
  if a.anchor_at is not null then raise exception 'conflict: Pause an activated authority; do not discard its cutoff' using errcode='23505'; end if;
 elsif v_action='pause' then
  update public.stock_authorities set state='paused',revision=revision+1,updated_at=clock_timestamp() where inventory_item_id=i.id returning * into a;
 elsif v_action in ('activate','recount') then
  if c.status<>'active' then raise exception 'forbidden: Active authorized connection required' using errcode='42501'; end if;
  if coalesce(p_input->>'quantity'!~'^(0|[1-9][0-9]{0,8})$',true)
    or coalesce(length(p_input->>'watermark') not between 1 and 300,true)
    or coalesce(length(p_input->>'evidence') not between 5 and 2000,true) then
   raise exception 'invalid: Complete pool count, source cutoff and evidence required' using errcode='22023'; end if;
  q:=(p_input->>'quantity')::integer; at_time:=(p_input->>'asOf')::timestamptz;
  if at_time is null or not isfinite(at_time) or at_time>clock_timestamp()
    or (a.anchor_at is not null and at_time<=a.anchor_at)
    or exists(select 1 from public.inventory_changes where inventory_item_id=i.id and coalesce(source_effective_at,created_at)>at_time) then
   raise exception 'conflict: Count cutoff predates known stock changes; recount with a current watermark' using errcode='23505'; end if;
  v_change:=stock_authority.write_change(i.id,q-i.quantity_on_hand,'correction',at_time,jsonb_build_object('kind','count','request',v_request,'evidence',p_input->>'evidence'),auth.uid());
  update public.stock_authorities set state='live',anchor_at=at_time,anchor_quantity=q,anchor_watermark=p_input->>'watermark',
   anchor_evidence=v_request,revision=revision+1,verified_by=auth.uid(),updated_at=clock_timestamp() where inventory_item_id=i.id returning * into a;
 else
  if a.anchor_at is null or a.state<>'live' or c.status<>'active' or a.mode<>'movement_derived'
    or p_input->'independentRemoval' is distinct from 'true'::jsonb
    or coalesce(p_input->>'kind' not in ('waste','internal_consumption'),true)
    or coalesce(p_input->>'quantity'!~'^[1-9][0-9]{0,8}$',true)
    or coalesce(length(p_input->>'evidence') not between 5 and 2000,true) then
   raise exception 'invalid: Confirm a distinct non-sale removal with evidence' using errcode='22023'; end if;
  at_time:=(p_input->>'asOf')::timestamptz;
  if at_time is null or at_time<=a.anchor_at then raise exception 'conflict: Removal is already covered by the count cutoff' using errcode='23505'; end if;
  v_change:=stock_authority.write_change(i.id,-(p_input->>'quantity')::integer,
    case when p_input->>'kind'='waste' then 'waste'::public.inventory_change_source_t else 'kitchen_use'::public.inventory_change_source_t end,
    at_time,jsonb_build_object('kind',p_input->>'kind','request',v_request,'evidence',p_input->>'evidence','independentRemoval',true),auth.uid());
 end if;
 result:=jsonb_build_object('version',1,'itemId',i.id,'state',a.state,'revision',a.revision,'changeId',v_change);
 insert into stock_authority.commands values(o,v_request,h,result);
 return result;
end $$;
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
   if old is not null and (old->>'catalogItemId' is distinct from l->>'catalogItemId' or old->>'variantKey' is distinct from l->>'variantKey'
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
   effects:=effects||jsonb_build_array(jsonb_build_object('itemId',i.id,'delta',delta,'quantity',qty,'lineId',l->>'id','mode',a.mode));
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

-- The read adapters supply a complete normalized provider result for a durable
-- authenticated hint. Child revision, stock effect and parent receipt commit together.
create function public.commit_pos_snapshot_v1(p_connection uuid,p_token uuid,p_hint uuid,p_snapshot jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare c public.source_connections; hint public.source_intake; child public.source_intake;
 v_id uuid; result jsonb; h text; s jsonb;
begin
 c:=public.source_assert_worker_v1(p_connection,p_token);
 if c.purpose<>'pos' or c.status<>'active' then raise exception 'forbidden: Active POS source required' using errcode='42501'; end if;
 select * into hint from public.source_intake where id=p_hint and connection_id=c.id and organization_id=c.organization_id for update;
 if not found then raise exception 'forbidden: POS hint unavailable' using errcode='42501'; end if;
 if jsonb_typeof(p_snapshot) is distinct from 'object' or octet_length(p_snapshot::text)>262144 then
  raise exception 'invalid: Bounded POS snapshot required' using errcode='22023'; end if;
 -- Caller-provided mappings never participate in source identity or stock authority.
 s:=jsonb_set(p_snapshot,'{lines}',coalesce((select jsonb_agg(value||'{"mapping":null,"authority":null}'::jsonb order by value->>'id')
  from jsonb_array_elements(p_snapshot->'lines')),'[]'));
 h:=encode(extensions.digest(s::text,'sha256'),'hex');
 if hint.state='complete' and hint.receipt->>'version'='pos-hint-v1' then
  if hint.receipt->>'hash'<>h then raise exception 'conflict: Completed provider hint changed' using errcode='23505'; end if;
  return hint.receipt->'result';
 end if;
 if hint.state<>'processing' or hint.lease_token is distinct from p_token or hint.lease_until<=clock_timestamp() then
  raise exception 'forbidden: POS hint claim expired' using errcode='42501'; end if;
 v_id:=public.source_accept_object_v1(c.id,jsonb_build_object('objectId',(s->>'kind')||':'||(s->>'objectId'),
   'revision',s->'revision'->>'id','deliveryId','normalized:'||hint.id,'effectiveAt',s->>'occurredAt','payload',s));
 if v_id=hint.id then raise exception 'invalid: Provider hint must differ from normalized object' using errcode='22023'; end if;
 select * into child from public.source_intake where id=v_id for update;
 if child.state not in ('complete','review') then
  if child.state='processing' and child.lease_token is distinct from p_token and child.lease_until>clock_timestamp() then
   raise exception 'conflict: POS revision is claimed by another worker' using errcode='23505'; end if;
  if child.attempts>=5 then raise exception 'conflict: POS revision needs recovery review' using errcode='23505'; end if;
  update public.source_intake set state='processing',attempts=attempts+1,lease_token=p_token,lease_until=c.lease_until where id=v_id;
  result:=public.commit_pos_source_v1(c.id,p_token,v_id);
 else
  result:=child.receipt;
 end if;
 update public.source_intake set state='complete',receipt=jsonb_build_object('version','pos-hint-v1','hash',h,'intakeId',v_id,'result',result),
  completed_at=clock_timestamp(),lease_token=null,lease_until=null where id=hint.id;
 return result;
end $$;
revoke all on function public.commit_pos_snapshot_v1(uuid,uuid,uuid,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.commit_pos_snapshot_v1(uuid,uuid,uuid,jsonb) to service_role;

commit;
