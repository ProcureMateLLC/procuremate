-- PM-673 forward recovery: versioned paused mapping correction and count coverage.
begin;
create or replace function public.set_pos_product_mapping_v1(p_input jsonb) returns uuid
language plpgsql security definer set search_path='' as $$
declare o uuid:=stock_authority.require_operator(); c public.source_connections; i public.inventory_items;
 m public.pos_product_mappings; prior public.pos_product_mappings; n numeric; d numeric;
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
 if exists(select 1 from public.stock_authorities where inventory_item_id=i.id and anchor_at is not null and state<>'paused') then
  raise exception 'conflict: An activated mapping requires reconciliation before replacement' using errcode='23505'; end if;
 select * into m from public.pos_product_mappings where connection_id=c.id and (inventory_item_id=i.id or (catalog_id=p_input->>'catalogId' and variant_key=p_input->>'variantKey')) for update;
 if found then
  if m.inventory_item_id=i.id and m.catalog_id=p_input->>'catalogId' and m.variant_key=p_input->>'variantKey' and m.from_unit=p_input->>'fromUnit' and m.to_unit=i.unit and m.numerator=n and m.denominator=d then return m.version; end if;
  if m.inventory_item_id<>i.id or coalesce(length(p_input->>'evidence') not between 5 and 2000,true) then
   raise exception 'conflict: Review the existing exact mapping before replacement' using errcode='23505'; end if;
  prior:=m;
  update public.pos_product_mappings set catalog_id=p_input->>'catalogId',variant_key=p_input->>'variantKey',from_unit=p_input->>'fromUnit',
    to_unit=i.unit,numerator=n,denominator=d,version=gen_random_uuid(),verified_by=auth.uid(),evidence=p_input->>'evidence',created_at=clock_timestamp()
    where connection_id=c.id and inventory_item_id=i.id returning * into m;
  insert into stock_authority.commands values(o,m.version,encode(extensions.digest(p_input::text,'sha256'),'hex'),
    jsonb_build_object('kind','mapping_revision','before',to_jsonb(prior),'after',to_jsonb(m),'operator',auth.uid()));
  return m.version;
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
   anchor_evidence=v_request,mapping_version=m.version,revision=revision+1,verified_by=auth.uid(),updated_at=clock_timestamp() where inventory_item_id=i.id returning * into a;
  -- A new complete count can cover older unresolved physical effects. Keep the
  -- original snapshot and reason; this does not certify its demand or payment data.
  update public.source_intake pending set state='complete',completed_at=clock_timestamp(),
    receipt=receipt||jsonb_build_object('priorReviewReason',receipt->'reviewReason','reviewReason',null,
      'resolution','covered_by_verified_count','resolvedBy',auth.uid(),'countRequestId',v_request)
   where pending.connection_id=c.id and pending.state='review' and pending.receipt->>'version'='stock-source-v1'
    and exists(select 1 from jsonb_array_elements(pending.payload->'lines') line
      join public.pos_product_mappings map on map.connection_id=c.id and map.catalog_id=line->>'catalogItemId' and map.variant_key=line->>'variantKey'
      where map.inventory_item_id=i.id)
    and not exists(select 1 from jsonb_array_elements(pending.payload->'lines') line
      left join public.pos_product_mappings map on map.connection_id=c.id and map.catalog_id=line->>'catalogItemId' and map.variant_key=line->>'variantKey'
      left join public.stock_authorities authority on authority.inventory_item_id=map.inventory_item_id and authority.connection_id=c.id
      where authority.anchor_at is null or authority.anchor_at<coalesce(pending.effective_at,pending.received_at));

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
create or replace function public.load_stock_authority_controls_v1(p_after uuid default null) returns jsonb
language plpgsql security definer set search_path='' as $$
declare o uuid:=stock_authority.require_operator(); rows jsonb; cursor_id uuid;
begin
 select jsonb_agg(jsonb_build_object('id',i.id,'name',i.display_name,'unit',i.unit,'quantity',i.quantity_on_hand,
  'mappings',coalesce((select jsonb_agg(jsonb_build_object('connectionId',m.connection_id,'catalogId',m.catalog_id,'variantKey',m.variant_key,
    'fromUnit',m.from_unit,'numerator',m.numerator::text,'denominator',m.denominator::text,'version',m.version))
    from public.pos_product_mappings m where m.inventory_item_id=i.id),'[]'),
  'authority',(select jsonb_build_object('connectionId',a.connection_id,'mode',a.mode,'state',a.state,'revision',a.revision,
    'asOf',a.anchor_at,'watermark',a.anchor_watermark) from public.stock_authorities a where a.inventory_item_id=i.id)) order by i.id)
 into rows from (select * from public.inventory_items where organization_id=o and removed_at is null and canonical_item_id is not null
  and room_id is not null and nullif(unit,'') is not null and (p_after is null or id>p_after) order by id limit 100) i;
 cursor_id:=(rows->-1->>'id')::uuid;
 return jsonb_build_object('connections',coalesce((select jsonb_agg(jsonb_build_object('id',id,'provider',provider,'status',status) order by id)
  from public.source_connections where organization_id=o and purpose='pos' and status<>'disconnected'),'[]'),
  'issues',coalesce((select jsonb_agg(jsonb_build_object('intakeId',pending.id,'connectionId',pending.connection_id,
    'objectId',pending.object_id,'reason',pending.receipt->>'reviewReason') order by pending.received_at)
    from (select si.* from public.source_intake si join public.source_connections sc on sc.id=si.connection_id
      where si.organization_id=o and sc.purpose='pos' and si.state='review' and si.receipt->>'version'='stock-source-v1'
      order by si.received_at limit 100) pending),'[]'),
  'items',coalesce(rows,'[]'),'next',case when exists(select 1 from public.inventory_items where organization_id=o and removed_at is null
    and canonical_item_id is not null and room_id is not null and nullif(unit,'') is not null and id>cursor_id) then cursor_id else null end);
end $$;
commit;
