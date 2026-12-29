-- PM-669: observations only. P14 owns ingress/authentication/leases/checkpoints;
-- P22 owns final stock enforcement. No trigger, ledger write or activation here.
begin;
set local lock_timeout='3s';
create table public.pos_shadow_observations (
 id uuid primary key default gen_random_uuid(),
 organization_id uuid not null references public.organizations(id) on delete cascade,
 provider text not null check(provider in ('clover','square','toast')),
 connection_id uuid not null,
 source_receipt_id uuid not null,
 object_kind text not null check(object_kind in ('sale','physical_return','financial_refund','maintained_count')),
 object_id text not null check(length(object_id) between 1 and 200),
 revision_id text not null check(length(revision_id) between 1 and 200),
 snapshot jsonb not null check(jsonb_typeof(snapshot)='object' and octet_length(snapshot::text)<=262144),
 fact_hash text generated always as (encode(extensions.digest(snapshot::text,'sha256'),'hex')) stored,
 ingested_at timestamptz not null default now(),
 check(snapshot->>'version'='pos-shadow-v1' and snapshot->>'kind'=object_kind
   and snapshot->>'objectId'=object_id and snapshot->'revision'->>'id'=revision_id),
 unique(organization_id,provider,connection_id,object_kind,object_id,revision_id,fact_hash)
);
create index pos_shadow_org_page_idx on public.pos_shadow_observations(organization_id,id);
alter table public.pos_shadow_observations enable row level security;
revoke all on public.pos_shadow_observations from public,anon,authenticated,service_role;
grant select on public.pos_shadow_observations to authenticated;
grant select,insert on public.pos_shadow_observations to service_role;
create policy pos_shadow_private_read on public.pos_shadow_observations for select to authenticated
 using(organization_id=(select public.current_organization_id()) and (select public.is_owner_or_manager()));
comment on table public.pos_shadow_observations is 'C01/C07 POS observations, never a stock/spend/demand ledger. No review write permission. Same-version conflicting snapshots are retained for quarantine. P14 authenticated source integration remains required.';
comment on column public.pos_shadow_observations.connection_id is 'Opaque future P14 connection reference, not proof of source authentication. No connection or credential is provisioned by P18.';

create function public.record_pos_shadow_v1(p_organization uuid,p_provider text,p_connection uuid,p_source_receipt uuid,p_snapshot jsonb)
returns uuid language plpgsql security invoker set search_path='' as $$
declare v_id uuid; v_hash text; l jsonb; m jsonb; a jsonb; c jsonb;
begin
 if p_connection is null or p_source_receipt is null or not exists(select 1 from public.organizations where id=p_organization and deleted_at is null) then
  raise exception using errcode='42501',message='POS source scope unavailable';
 end if;
 if jsonb_typeof(p_snapshot) is distinct from 'object'
  or octet_length(p_snapshot::text)>262144
  or not(p_snapshot ?& array['version','objectId','kind','state','revision','occurredAt','businessDate','transformVersion','amount','eligibility','lines'])
  or p_snapshot-array['version','objectId','kind','state','revision','occurredAt','businessDate','transformVersion','amount','eligibility','lines']<>'{}'::jsonb
  or p_snapshot->>'version' is distinct from 'pos-shadow-v1'
  or p_snapshot->>'state' not in ('active','voided')
  or jsonb_typeof(p_snapshot->'lines') is distinct from 'array'
  or jsonb_array_length(p_snapshot->'lines')>500
  or jsonb_typeof(p_snapshot->'revision') is distinct from 'object'
  or not(p_snapshot->'revision' ?& array['id','sequence'])
  or (p_snapshot->'revision')-array['id','sequence']<>'{}'::jsonb
  or (p_snapshot->'revision'->>'sequence' is not null and p_snapshot->'revision'->>'sequence'!~'^(0|[1-9][0-9]{0,37})$')
  or jsonb_typeof(p_snapshot->'eligibility') is distinct from 'object'
  or not(p_snapshot->'eligibility' ?& array['ownAnalytics','ownPersonalization','crossOrg','modelTraining'])
  or (p_snapshot->'eligibility')-array['ownAnalytics','ownPersonalization','crossOrg','modelTraining']<>'{}'::jsonb
  or jsonb_typeof(p_snapshot->'eligibility'->'ownAnalytics') is distinct from 'boolean'
  or jsonb_typeof(p_snapshot->'eligibility'->'ownPersonalization') is distinct from 'boolean'
  or p_snapshot->'eligibility'->'crossOrg' is distinct from 'false'::jsonb
  or p_snapshot->'eligibility'->'modelTraining' is distinct from 'false'::jsonb then
  raise exception using errcode='22023',message='Invalid POS shadow snapshot';
 end if;
 if (select count(*)<>count(distinct value->>'id') from jsonb_array_elements(p_snapshot->'lines')) then
  raise exception using errcode='22023',message='Duplicate POS line identity';
 end if;
 for l in select value from jsonb_array_elements(p_snapshot->'lines') loop
  if jsonb_typeof(l) is distinct from 'object'
   or not(l ?& array['id','catalogItemId','variantKey','label','quantity','unit','unsupported','mapping','authority'])
   or l-array['id','catalogItemId','variantKey','label','quantity','unit','unsupported','mapping','authority']<>'{}'::jsonb then
   raise exception using errcode='22023',message='Invalid POS line';
  end if;
  m:=nullif(l->'mapping','null'::jsonb); a:=nullif(l->'authority','null'::jsonb);
  if m is not null then
   c:=m->'conversion';
   if jsonb_typeof(m) is distinct from 'object'
    or not(m ?& array['catalogItemId','variantKey','inventoryItemId','productId','roomId','version','verifiedBy','conversion'])
    or m-array['catalogItemId','variantKey','inventoryItemId','productId','roomId','version','verifiedBy','conversion']<>'{}'::jsonb
    or jsonb_typeof(c) is distinct from 'object'
    or not(c ?& array['fromUnit','toUnit','numerator','denominator','evidenceId'])
    or c-array['fromUnit','toUnit','numerator','denominator','evidenceId']<>'{}'::jsonb
    or c->>'numerator'!~'^[1-9][0-9]{0,37}$' or c->>'denominator'!~'^[1-9][0-9]{0,37}$'
    or length(c->>'evidenceId') not between 1 and 200 then
    raise exception using errcode='22023',message='Invalid POS mapping';
   end if;
   if not exists(select 1 from public.inventory_items i
     where i.id=(m->>'inventoryItemId')::uuid and i.organization_id=p_organization
      and i.canonical_item_id=(m->>'productId')::uuid and i.room_id=(m->>'roomId')::uuid
      and i.unit=c->>'toUnit' and i.removed_at is null)
    or not exists(select 1 from public.users u where u.id=(m->>'verifiedBy')::uuid
      and u.organization_id=p_organization and u.role in ('owner','manager') and u.removed_at is null) then
    raise exception using errcode='42501',message='POS mapping outside authorized scope';
   end if;
  end if;
  if a is not null and (jsonb_typeof(a) is distinct from 'object'
   or not(a ?& array['mode','productId','roomId','mappingVersion','anchor'])
   or a-array['mode','productId','roomId','mappingVersion','anchor']<>'{}'::jsonb
   or a->>'mode' not in ('movement_derived','upstream_count_reconciled')) then
   raise exception using errcode='22023',message='Invalid shadow authority declaration';
  end if;
 end loop;
 v_hash:=encode(extensions.digest(p_snapshot::text,'sha256'),'hex');
 insert into public.pos_shadow_observations(organization_id,provider,connection_id,source_receipt_id,object_kind,object_id,revision_id,snapshot)
 values(p_organization,p_provider,p_connection,p_source_receipt,p_snapshot->>'kind',p_snapshot->>'objectId',p_snapshot->'revision'->>'id',p_snapshot)
 on conflict(organization_id,provider,connection_id,object_kind,object_id,revision_id,fact_hash) do nothing returning id into v_id;
 if v_id is null then
  select id into v_id from public.pos_shadow_observations where organization_id=p_organization and provider=p_provider
   and connection_id=p_connection and object_kind=p_snapshot->>'kind' and object_id=p_snapshot->>'objectId'
   and revision_id=p_snapshot->'revision'->>'id' and fact_hash=v_hash;
 end if;
 return v_id;
end $$;
revoke all on function public.record_pos_shadow_v1(uuid,text,uuid,uuid,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.record_pos_shadow_v1(uuid,text,uuid,uuid,jsonb) to service_role;
commit;
