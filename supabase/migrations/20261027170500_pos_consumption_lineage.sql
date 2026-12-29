-- PM-661. Retained POS facts supply demand on the original timeline; their
-- physical ledger effects must not supply the same demand a second time.
begin;
set local lock_timeout='5s';
alter table public.inventory_changes add column source_intake_id uuid references public.source_intake(id);
create index inventory_change_source_intake on public.inventory_changes(source_intake_id) where source_intake_id is not null;
comment on column public.inventory_changes.source_intake_id is
 'Protected POS effect lineage. Retained source revisions supply consumption; this stock ledger row does not. No new financial or stock ledger.';

create or replace function stock_authority.write_change(p_item uuid,p_delta integer,p_source public.inventory_change_source_t,
 p_effective timestamptz,p_evidence jsonb,p_actor uuid) returns uuid
language plpgsql security definer set search_path='' as $$
declare i public.inventory_items; v_id uuid; v_intake uuid;
begin
 select * into strict i from public.inventory_items where id=p_item for update;
 if p_delta=0 then return null; end if;
 if i.removed_at is not null or i.quantity_on_hand+p_delta<0 or p_effective is null
   or not isfinite(p_effective) or p_effective>clock_timestamp() then
  raise exception 'conflict: Verify stock and the original event time' using errcode='23505';
 end if;
 if p_evidence ? 'intakeId' then
  select si.id into v_intake from public.source_intake si
   join public.source_connections c on c.id=si.connection_id and c.organization_id=si.organization_id
   where si.id::text=p_evidence->>'intakeId' and si.organization_id=i.organization_id
    and si.connection_id::text=p_evidence->>'connectionId' and c.purpose='pos'
    and c.operator_id=p_actor and si.state='processing' and si.lease_token=c.lease_token
    and si.lease_until>clock_timestamp() and c.lease_until>clock_timestamp()
    and si.effective_at=p_effective and si.payload->>'kind'=p_evidence->>'kind';
  if v_intake is null then raise exception 'forbidden: Claimed POS source effect required' using errcode='42501'; end if;
 end if;
 insert into stock_authority.write_permits values(txid_current(),p_item,p_delta);
 v_id:=public.apply_inventory_change(i.organization_id,p_item,p_delta,p_source,null,p_evidence::text,p_actor);
 delete from stock_authority.write_permits where transaction_id=txid_current() and item_id=p_item;
 update public.inventory_changes set source_effective_at=p_effective,source_intake_id=v_intake,
   consumption_subtype=case when p_evidence->>'kind'='sale' then 'sale'
     when p_evidence->>'kind' in ('waste','internal_consumption') then p_evidence->>'kind' end,
   consumption_eligible=v_intake is null and coalesce(p_evidence->>'kind' in ('waste','internal_consumption'),false)
   where id=v_id;
 return v_id;
end $$;
-- Only exact existing atomic receipts are backfilled. Arbitrary note text, an
-- unprocessed intake, a foreign tenant or an ambiguous match is not lineage.
with proven as (
 select ic.id,si.id intake_id,count(*) over(partition by si.id,effect->>'lineId') as matches
 from public.source_intake si
 join public.source_connections c on c.id=si.connection_id and c.organization_id=si.organization_id and c.purpose='pos'
 join public.pos_shadow_observations o on o.source_receipt_id=si.id and o.organization_id=si.organization_id
  and o.connection_id=c.id and o.id::text=si.receipt->>'observationId'
 cross join lateral jsonb_array_elements(si.receipt->'effects') effect
 join public.inventory_changes ic on ic.organization_id=si.organization_id and ic.inventory_item_id::text=effect->>'itemId'
  and to_jsonb(ic.quantity_delta)=effect->'delta' and ic.source_effective_at=si.effective_at
  and ic.created_by=c.operator_id and ic.notes=jsonb_build_object('kind',o.object_kind,'intakeId',si.id,
    'lineId',effect->>'lineId','connectionId',c.id)::text
 where si.state='complete' and si.receipt->>'version'='stock-source-v1'
)
update public.inventory_changes ic set source_intake_id=p.intake_id,consumption_eligible=false
 from proven p where p.id=ic.id and p.matches=1;

-- Authenticated stock readers get count evidence, never merchant revenue,
-- credentials, account keys or authority watermarks. Existing trusted analytics
-- sweeps use service_role and must apply the same source-rights predicate.
create view public.pos_consumption_evidence_v1 with(security_barrier=true) as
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
  case when line->'mapping'<>'null'::jsonb then line->'mapping'
   when m.version is not null and item.id is not null then jsonb_build_object(
    'catalogItemId',m.catalog_id,'variantKey',m.variant_key,'inventoryItemId',item.id,
    'productId',item.canonical_item_id,'roomId',item.room_id,'version',m.version,'verifiedBy',m.verified_by,
    'conversion',jsonb_build_object('fromUnit',m.from_unit,'toUnit',m.to_unit,
     'numerator',m.numerator::text,'denominator',m.denominator::text,'evidenceId',m.version))
   else null end) order by line->>'id'),'[]') lines
 from jsonb_array_elements(o.snapshot->'lines') line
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
revoke all on public.pos_consumption_evidence_v1 from public,anon,authenticated,service_role;
grant select on public.pos_consumption_evidence_v1 to authenticated,service_role;
comment on view public.pos_consumption_evidence_v1 is
 'Count-only receipted POS sale revisions. Current and original analytics rights both apply. Restricted predecessors remain visible as ineligible to prevent laundering a revision. No coverage guarantee or stock write.';
commit;
