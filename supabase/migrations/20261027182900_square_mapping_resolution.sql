-- PM671: disambiguate the mapping row variable from its SQL alias.
begin;
create or replace function public.square_mapping_units_v1(p_connection uuid,p_token uuid,p_catalog_ids text[]) returns jsonb
language plpgsql security definer set search_path='' as $$
declare c public.source_connections; m record; v jsonb; result jsonb:='[]';
begin
 c:=public.source_assert_worker_v1(p_connection,p_token);
 if c.provider<>'square' or c.status<>'active' or coalesce(array_length(p_catalog_ids,1),0)>500 then raise exception 'forbidden: Bounded Square mappings required' using errcode='42501'; end if;
 for m in select pm.* from public.pos_product_mappings pm join public.inventory_items i on i.id=pm.inventory_item_id and i.organization_id=c.organization_id
  where pm.connection_id=c.id and pm.catalog_id=any(p_catalog_ids) and i.unit=pm.to_unit and i.removed_at is null limit 501 loop
  begin v:=m.variant_key::jsonb; exception when invalid_text_representation then continue; end;
  if jsonb_typeof(v)<>'array' or jsonb_array_length(v)<>3 then continue; end if;
  if jsonb_typeof(v->0)<>'string' or v->>1 is distinct from m.catalog_id or not(c.consent->'locationIds' ? (v->>0))
   or (v->2<>'null'::jsonb and (jsonb_typeof(v->2)<>'string' or (v->>2)!~'^(0|[1-9][0-9]{0,37})$')) then continue; end if;
  result:=result||jsonb_build_array(jsonb_build_object('merchantId',split_part(c.account_key,':',2),'locationId',v->>0,
   'variationId',m.catalog_id,'catalogVersion',v->2,'sourceUnit',m.from_unit,'mapping',null,'authority',null));
 end loop;
 if jsonb_array_length(result)>500 then raise exception 'invalid: Mapping page too large' using errcode='22023'; end if;
 return result;
end $$;
commit;
