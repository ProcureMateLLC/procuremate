-- PM-661 forward identity guard. Retain raw evidence; hold usage when the
-- current item no longer represents the exact historical product/pool/unit.
begin;
set local lock_timeout='5s';
create or replace view public.pos_consumption_evidence_v1 with(security_barrier=true) as
select o.id,o.organization_id,o.connection_id,o.provider,o.source_receipt_id,o.ingested_at,
 o.snapshot || jsonb_build_object('amount',null,'lines',mapped.lines,'eligibility',
  jsonb_build_object('ownAnalytics',
   o.snapshot->'eligibility'->'ownAnalytics'='true'::jsonb and c.own_analytics and exists(
    select 1 from public.users operator join public.role_capabilities rc on rc.role=operator.role
     and rc.capability='inventory.adjust' and rc.granted
    where operator.id=c.operator_id and operator.organization_id=c.organization_id
     and operator.role in ('owner','manager') and operator.removed_at is null),
   'ownPersonalization',false,'crossOrg',false,'modelTraining',false)) as snapshot
from public.pos_shadow_observations o
join public.source_connections c on c.id=o.connection_id and c.organization_id=o.organization_id and c.provider=o.provider and c.purpose='pos'
join public.source_intake si on si.id=o.source_receipt_id and si.connection_id=c.id and si.organization_id=c.organization_id
 and si.receipt->>'version'='stock-source-v1' and si.receipt->>'observationId'=o.id::text and si.state in ('complete','review')
cross join lateral (
 select coalesce(jsonb_agg(line || jsonb_build_object('authority',null,'mapping',
  case when line->'mapping'<>'null'::jsonb then
   case when recorded_item.id is not null then line->'mapping' else null end
   when m.version is not null and item.id is not null then jsonb_build_object(
    'catalogItemId',m.catalog_id,'variantKey',m.variant_key,'inventoryItemId',item.id,
    'productId',item.canonical_item_id,'roomId',item.room_id,'version',m.version,'verifiedBy',m.verified_by,
    'conversion',jsonb_build_object('fromUnit',m.from_unit,'toUnit',m.to_unit,
     'numerator',m.numerator::text,'denominator',m.denominator::text,'evidenceId',m.version))
   else null end) order by line->>'id'),'[]') lines
 from jsonb_array_elements(o.snapshot->'lines') line
 left join public.inventory_items recorded_item on recorded_item.id::text=line->'mapping'->>'inventoryItemId'
  and recorded_item.organization_id=c.organization_id
  and recorded_item.canonical_item_id::text=line->'mapping'->>'productId'
  and recorded_item.room_id::text=line->'mapping'->>'roomId'
  and recorded_item.unit=line->'mapping'->'conversion'->>'toUnit'
 left join public.pos_product_mappings m on m.connection_id=c.id and m.organization_id=c.organization_id
  and m.catalog_id=line->>'catalogItemId' and m.variant_key=line->>'variantKey' and m.from_unit=line->>'unit'
 left join public.inventory_items item on item.id=m.inventory_item_id and item.organization_id=c.organization_id
  and item.unit=m.to_unit and item.canonical_item_id is not null and item.room_id is not null
) mapped
where o.object_kind='sale' and exists(select 1 from public.organizations org where org.id=o.organization_id and org.deleted_at is null)
 and ((select auth.role())='service_role' or ((select auth.role())='authenticated'
  and o.organization_id=(select public.current_organization_id()) and exists(
   select 1 from public.users reader where reader.id=(select auth.uid())
    and reader.organization_id=o.organization_id and reader.removed_at is null)));
commit;
