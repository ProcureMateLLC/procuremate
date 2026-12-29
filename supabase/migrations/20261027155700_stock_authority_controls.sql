-- PM-673 bounded operator read model; strings preserve exact conversion arithmetic.
begin;
create function public.load_stock_authority_controls_v1(p_after uuid default null) returns jsonb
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
  'items',coalesce(rows,'[]'),'next',case when exists(select 1 from public.inventory_items where organization_id=o and removed_at is null
    and canonical_item_id is not null and room_id is not null and nullif(unit,'') is not null and id>cursor_id) then cursor_id else null end);
end $$;
revoke all on function public.load_stock_authority_controls_v1(uuid) from public,anon,authenticated,service_role;
grant execute on function public.load_stock_authority_controls_v1(uuid) to authenticated;
commit;
