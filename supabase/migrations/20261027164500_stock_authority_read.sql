-- PM-662: read committed PM-673 authority without exposing private source data.
-- This owner-executed view has an explicit authenticated tenant/member boundary;
-- granting the underlying source tables to stock readers would expose credentials/intake.
begin;
set local lock_timeout = '5s';
create view public.stock_authority_health_v1 with (security_barrier=true) as
select a.inventory_item_id as id, a.organization_id, a.product_id, a.room_id,
 a.connection_id, a.mode, a.state, a.unit, a.mapping_version, a.revision,
 a.anchor_at, a.anchor_quantity, a.anchor_evidence,
 i.quantity_on_hand as quantity, c.status as connection_status, c.last_success_at,
 c.last_error_code,
 exists(select 1 from public.pos_product_mappings m where m.connection_id=a.connection_id
   and m.inventory_item_id=a.inventory_item_id and m.organization_id=a.organization_id
   and m.version=a.mapping_version and m.to_unit=a.unit) as mapping_current,
 (c.own_analytics and c.purpose='pos' and exists(
   select 1 from public.users u join public.role_capabilities rc on rc.role=u.role
    and rc.capability='inventory.adjust' and rc.granted
   where u.id=c.operator_id and u.organization_id=c.organization_id
    and u.role in ('owner','manager') and u.removed_at is null)) as source_authorized,
 exists(select 1 from public.source_intake si where si.connection_id=c.id
   and si.state in ('pending','processing')) as has_pending,
 exists(select 1 from public.source_intake si where si.connection_id=c.id
   and si.state in ('review','failed')) as has_review
from public.stock_authorities a
join public.inventory_items i on i.id=a.inventory_item_id and i.organization_id=a.organization_id
join public.source_connections c on c.id=a.connection_id and c.organization_id=a.organization_id
where (select auth.role())='authenticated' and a.organization_id=(select public.current_organization_id())
 and i.removed_at is null and exists(
   select 1 from public.users reader join public.organizations org on org.id=reader.organization_id
   where reader.id=(select auth.uid()) and reader.organization_id=a.organization_id
    and reader.removed_at is null and org.deleted_at is null);
revoke all on public.stock_authority_health_v1 from public,anon,authenticated,service_role;
grant select on public.stock_authority_health_v1 to authenticated;
comment on view public.stock_authority_health_v1 is
 'Tenant-scoped current authority health. last_success_at is a processing timestamp, never complete-through coverage. No credentials, account identifiers or source payloads.';
commit;
