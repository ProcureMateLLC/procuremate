-- PM-673: reconcile a physical receipt and a complete upstream count together.
-- The receipt records actual units; the count supplies the sole stock effect.
begin;
create function public.reconcile_source_receipt_v1(p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare o uuid:=stock_authority.require_operator(); c public.source_connections;
 r public.recommendations; a public.stock_authorities; previous stock_authority.commands;
 v_request uuid:=(p_input->>'requestId')::uuid; h text:=encode(extensions.digest(p_input::text,'sha256'),'hex');
 received integer; count_receipt jsonb; result jsonb;
begin
 if public.role_has_capability(auth.uid(),'recommendation.lifecycle') is not true then
  raise exception 'forbidden: Receiving permission required' using errcode='42501'; end if;
 if jsonb_typeof(p_input) is distinct from 'object' or v_request is null
   or p_input-array['requestId','connectionId','recommendationId','receivedQuantity','quantity','asOf','watermark','evidence','receiptIncludedInCount']<>'{}'::jsonb
   or p_input->'receiptIncludedInCount' is distinct from 'true'::jsonb
   or coalesce(p_input->>'receivedQuantity'!~'^[1-9][0-9]{0,5}$',true) then
  raise exception 'invalid: Confirm actual received units included in the full count' using errcode='22023'; end if;
 perform pg_advisory_xact_lock(hashtextextended(o::text||v_request::text,673));
 select * into previous from stock_authority.commands where organization_id=o and request_id=v_request;
 if found then
  if previous.payload_hash<>h then raise exception 'conflict: Receiving request changed' using errcode='23505'; end if;
  return previous.receipt;
 end if;
 c:=public.source_assert_operator_v1((p_input->>'connectionId')::uuid);
 select * into r from public.recommendations where id=(p_input->>'recommendationId')::uuid and organization_id=o;
 if not found then raise exception 'forbidden: Delivery unavailable' using errcode='42501'; end if;
 -- Same connection -> item lock order as source commits and count reconciliation.
 perform id from public.inventory_items where id=r.inventory_item_id and organization_id=o for update;
 select * into r from public.recommendations where id=r.id and organization_id=o for update;
 if r.status<>'awaiting_receipt' or r.expected_qty is null or r.expected_qty<=0 then
  raise exception 'conflict: Verify the pending delivery and expected units' using errcode='23505'; end if;
 select * into a from public.stock_authorities where inventory_item_id=r.inventory_item_id and connection_id=c.id for update;
 if not found or a.anchor_at is null or a.mode<>'upstream_count_reconciled' then
  raise exception 'conflict: This delivery is not governed by an upstream count' using errcode='23505'; end if;
 received:=(p_input->>'receivedQuantity')::integer;
 count_receipt:=public.control_stock_authority_v1(jsonb_build_object('requestId',gen_random_uuid(),'connectionId',c.id,
   'itemId',r.inventory_item_id,'mode',a.mode,'action','recount','quantity',p_input->>'quantity','asOf',p_input->>'asOf',
   'watermark',p_input->>'watermark','evidence',p_input->>'evidence'));
 perform public.rec_receive(r.id,received,r.invoice_id,
   case when received=r.expected_qty then 'match'::public.reconcile_status_t
     when received<r.expected_qty then 'short'::public.reconcile_status_t else 'over'::public.reconcile_status_t end,r.expected_qty);
 result:=jsonb_build_object('version',1,'kind','receipt_count_reconciliation','recommendationId',r.id,
   'receivedQuantity',received,'receiptIncludedInCount',true,'count',count_receipt);
 insert into stock_authority.commands values(o,v_request,h,result);
 return result;
end $$;
revoke all on function public.reconcile_source_receipt_v1(jsonb) from public,anon,authenticated,service_role;
grant execute on function public.reconcile_source_receipt_v1(jsonb) to authenticated;
create or replace function public.load_stock_authority_controls_v1(p_after uuid default null) returns jsonb
language plpgsql security definer set search_path='' as $$
declare o uuid:=stock_authority.require_operator(); rows jsonb; cursor_id uuid;
begin
 select jsonb_agg(jsonb_build_object('id',i.id,'name',i.display_name,'unit',i.unit,'quantity',i.quantity_on_hand,
  'receipts',coalesce((select jsonb_agg(jsonb_build_object('id',r.id,'expectedQuantity',r.expected_qty) order by r.created_at) from public.recommendations r where r.inventory_item_id=i.id and r.organization_id=o and r.status='awaiting_receipt'),'[]'),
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
