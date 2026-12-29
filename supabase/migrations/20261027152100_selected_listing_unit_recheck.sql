-- PM-629: later metadata edits cannot reuse a conversion for a different counting unit.
-- PM-629: evaluate the existing creation RPC before reading its new row.
-- A volatile call in a WHERE clause is not evaluated when the table is empty.
create or replace function public.select_inventory_listing_v1(p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  v_org uuid := public.current_organization_id();
  v_identity public.item_identifiers;
  v_item public.inventory_items;
  v_canonical uuid;
  v_vendor uuid := (p_input->>'vendorId')::uuid;
  v_target uuid := (p_input->>'targetItemId')::uuid;
  v_title text := btrim(p_input->>'title');
  v_url text := p_input->>'productUrl';
  v_unit text := btrim(p_input->>'unit');
  v_pack numeric := (p_input->>'packSize')::numeric;
  v_price numeric := (p_input->>'packPrice')::numeric;
  v_shipping numeric := (p_input->>'shipping')::numeric;
  v_key text;
  v_selected jsonb;
begin
  if auth.role() is distinct from 'authenticated' or auth.uid() is null or v_org is null
    or public.is_owner_or_manager() is not true
    or public.role_has_capability(auth.uid(),'inventory.create') is not true
    or not exists(select 1 from public.users where id=auth.uid() and organization_id=v_org and removed_at is null) then
    raise exception 'forbidden: Listing selection permission required' using errcode='42501';
  end if;
  if jsonb_typeof(p_input) is distinct from 'object'
    or p_input - array['version','title','brand','productUrl','packSize','unit','packPrice','shipping','targetItemId','confirmExisting','vendorId'] <> '{}'::jsonb
    or p_input->>'version' is distinct from 'selected-listing-v1'
    or coalesce(length(v_title) not between 1 and 500,true)
    or coalesce(length(v_unit) not between 1 and 32,true)
    or length(coalesce(p_input->>'brand',''))>120
    or coalesce(length(v_url) not between 1 and 2048,true)
    or v_url !~ '^https?://[a-zA-Z0-9.-]+(:[0-9]+)?/'
    or coalesce(v_pack not between 1 and 10000 or trunc(v_pack)<>v_pack,true)
    or coalesce(v_price<=0 or v_price>100000,true)
    or (v_shipping is not null and (v_shipping<0 or v_shipping>10000))
    or jsonb_typeof(p_input->'confirmExisting') is distinct from 'boolean'
    or (v_target is not null and p_input->'confirmExisting' is distinct from 'true'::jsonb) then
    raise exception 'invalid: Confirm exact product and units per listing' using errcode='22023';
  end if;
  if not exists(select 1 from public.vendors where id=v_vendor and organization_id=v_org) then
    raise exception 'forbidden: Listing vendor unavailable' using errcode='42501';
  end if;
  -- A URL including its variant query identifies this selection. A changed
  -- title/pack is a conflict to review, never an automatic remapping of stock.
  v_key := 'selected-listing-v1:' || encode(extensions.digest(v_url,'sha256'),'hex');
  perform pg_advisory_xact_lock(hashtext(v_org::text),hashtext(v_key));
  v_selected := jsonb_build_object('version','selected-listing-v1','productUrl',v_url,
    'title',v_title,'brand',p_input->'brand','packSize',v_pack,'unit',v_unit);
  select * into v_identity from public.item_identifiers where organization_id=v_org
    and identifier_type='custom' and identifier_value=v_key and vendor_id is null for update;
  if found then
    if v_identity.selected_listing->'identity' is distinct from v_selected then
      raise exception 'conflict: Listing identity or counting units changed; review the exact variant' using errcode='23505';
    end if;
    v_canonical := v_identity.canonical_item_id;
  end if;
  if v_target is not null then
    select * into v_item from public.inventory_items where id=v_target and organization_id=v_org and removed_at is null for update;
    if not found then raise exception 'forbidden: Selected stock item unavailable' using errcode='42501'; end if;
    if (v_canonical is not null and v_canonical<>v_item.canonical_item_id)
      or (v_item.unit is not null and lower(btrim(v_item.unit))<>lower(v_unit)) then
      raise exception 'conflict: Existing product or counting unit does not match' using errcode='23505';
    end if;
    v_canonical := v_item.canonical_item_id;
  elsif v_canonical is not null then
    select * into v_item from public.inventory_items where organization_id=v_org
      and canonical_item_id=v_canonical and removed_at is null order by created_at,id limit 1 for update;
  end if;
  if v_canonical is null then
    insert into public.canonical_items(canonical_name,vertical,category,unit_of_measure)
      select v_title,vertical,'other',v_unit from public.organizations where id=v_org returning id into v_canonical;
  end if;
  if v_item.id is null then
    -- The existing protected writer chooses Unassigned; initial quantity is
    -- unconditionally zero and cannot be supplied by a browser or worker.
    v_target := public.create_inventory_item(v_canonical,left(v_title,200),0,'manual');
    select * into strict v_item from public.inventory_items where id=v_target;
    update public.inventory_items set unit=v_unit,brand=p_input->>'brand' where id=v_item.id;
  end if;
  if v_item.unit is not null and lower(btrim(v_item.unit))<>lower(v_unit) then
    raise exception 'conflict: Existing product or counting unit does not match' using errcode='23505';
  end if;
  update public.inventory_items set unit=v_unit where id=v_item.id and unit is null;
  if v_item.canonical_item_id<>v_canonical then
    raise exception 'conflict: Product was merged; confirm the surviving identity' using errcode='23505';
  end if;
  if v_identity.id is null then
    insert into public.item_identifiers(canonical_item_id,identifier_type,identifier_value,organization_id,source,verified_at,selected_listing)
      values(v_canonical,'custom',v_key,v_org,'operator_selected_listing',clock_timestamp(),
        jsonb_build_object('identity',v_selected,'confirmedBy',auth.uid(),'confirmedAt',clock_timestamp()));
  end if;
  -- Legacy vendor prices require known shipping and whole-cent unit prices.
  -- Preserve unknown shipping in the selection response; do not store a zero
  -- or a rounded-to-zero unit quote just to populate a card.
  if v_shipping is not null and round(v_price/v_pack,2)>0 and not exists(
    select 1 from public.vendor_prices where inventory_item_id=v_item.id and vendor_id=v_vendor and is_current
      and source=v_url and pack_size=v_pack and unit_price=round(v_price/v_pack,2) and shipping=v_shipping
  ) then
    insert into public.vendor_prices(organization_id,inventory_item_id,vendor_id,unit_price,pack_size,shipping,source,notes)
      values(v_org,v_item.id,v_vendor,round(v_price/v_pack,2),v_pack::integer,v_shipping,v_url,'Operator-selected listing; not a certified delivered offer');
  end if;
  return jsonb_build_object('id',v_item.id,'display_name',v_item.display_name,'quantity_on_hand',v_item.quantity_on_hand,
    'selectedProduct',v_selected,'packPrice',v_price,'shipping',v_shipping);
end $$;
create or replace function public.guard_selected_order_identity_v1() returns trigger
language plpgsql security definer set search_path='' as $$
declare v_org uuid; v_item public.inventory_items; v_selected jsonb;
begin
  if tg_op='UPDATE' then
    if old.selected_product is not null and (new.selected_product is distinct from old.selected_product
      or new.inventory_item_id is distinct from old.inventory_item_id or new.product_url is distinct from old.product_url
      or new.pack_size is distinct from old.pack_size or new.quantity is distinct from old.quantity) then
      raise exception 'conflict: Ordered product identity is immutable' using errcode='23505';
    end if;
    return new;
  end if;
  select organization_id into v_org from public.retailer_orders where id=new.retailer_order_id;
  select * into v_item from public.inventory_items where id=new.inventory_item_id and organization_id=v_org and removed_at is null;
  if not found then raise exception 'forbidden: Ordered stock item unavailable' using errcode='42501'; end if;
  select selected_listing->'identity' into v_selected from public.item_identifiers where organization_id=v_org
    and canonical_item_id=v_item.canonical_item_id and selected_listing->'identity'->>'productUrl'=new.product_url;
  if v_selected is not null and v_item.unit is not null and lower(btrim(v_item.unit))<>lower(v_selected->>'unit') then
    raise exception 'conflict: Stock counting unit changed; confirm the conversion before ordering' using errcode='23505';
  end if;
  if v_selected is not null and (v_selected->>'packSize')::integer<>new.pack_size then
    raise exception 'conflict: Ordered pack does not match the confirmed listing' using errcode='23505';
  end if;
  if v_selected is null and exists(select 1 from public.item_identifiers where organization_id=v_org
    and canonical_item_id=v_item.canonical_item_id and selected_listing is not null) then
    raise exception 'conflict: Confirm this listing for the exact stock item before ordering' using errcode='23505';
  end if;
  new.selected_product := case when v_selected is not null then v_selected || jsonb_build_object('displayName',v_item.display_name,'canonicalItemId',v_item.canonical_item_id) else null end;
  return new;
end $$;
