-- PM-673. Authority metadata and receipts surround the EXISTING stock ledger.
-- Nothing is activated by this migration. Provider credentials/certification are separate.
begin;
set local lock_timeout='5s';
create schema stock_authority;
revoke all on schema stock_authority from public,anon,authenticated,service_role;

create table public.pos_product_mappings (
 connection_id uuid not null references public.source_connections(id),
 catalog_id text not null check(length(catalog_id) between 1 and 200),
 variant_key text not null check(length(variant_key) between 1 and 200),
 inventory_item_id uuid not null references public.inventory_items(id),
 organization_id uuid not null references public.organizations(id),
 from_unit text not null check(length(from_unit) between 1 and 100),
 to_unit text not null check(length(to_unit) between 1 and 100),
 numerator numeric(38,0) not null check(numerator>0),
 denominator numeric(38,0) not null check(denominator>0),
 version uuid not null default gen_random_uuid(),
 verified_by uuid not null references public.users(id),
 evidence text not null check(length(evidence) between 5 and 2000),
 created_at timestamptz not null default clock_timestamp(),
 primary key(connection_id,catalog_id,variant_key),
 unique(connection_id,inventory_item_id)
);
create table public.stock_authorities (
 inventory_item_id uuid primary key references public.inventory_items(id),
 organization_id uuid not null references public.organizations(id),
 product_id uuid not null references public.canonical_items(id),
 room_id uuid not null references public.rooms(id),
 connection_id uuid not null references public.source_connections(id),
 mode text not null check(mode in ('movement_derived','upstream_count_reconciled')),
 state text not null default 'shadow' check(state in ('shadow','live','paused')),
 unit text not null,
 mapping_version uuid not null,
 revision bigint not null default 1,
 anchor_at timestamptz,
 anchor_quantity integer check(anchor_quantity>=0),
 anchor_watermark text,
 anchor_evidence uuid,
 verified_by uuid not null references public.users(id),
 updated_at timestamptz not null default clock_timestamp(),
 unique(organization_id,product_id,room_id),
 check(state<>'live' or (anchor_at is not null and anchor_quantity is not null and anchor_watermark is not null and anchor_evidence is not null)),
 check(anchor_at is null or isfinite(anchor_at))
);
-- Idempotent operator command receipts, including zero-delta recounts. Not a stock ledger.
create table stock_authority.commands (
 organization_id uuid not null, request_id uuid not null, payload_hash text not null,
 receipt jsonb not null, primary key(organization_id,request_id)
);
-- Transaction-local write capability, inaccessible to app and worker roles. Removed
-- in the same transaction. GUCs, proof JSON and service-role input cannot mint one.
create table stock_authority.write_permits (
 transaction_id bigint not null, item_id uuid not null, delta integer not null,
 primary key(transaction_id,item_id)
);
revoke all on all tables in schema stock_authority from public,anon,authenticated,service_role;
alter table public.pos_product_mappings enable row level security;
alter table public.stock_authorities enable row level security;
revoke all on public.pos_product_mappings,public.stock_authorities from public,anon,authenticated,service_role;
grant select on public.stock_authorities to authenticated;
grant select on public.pos_product_mappings to authenticated;
create policy stock_authority_read on public.stock_authorities for select to authenticated
 using(organization_id=(select public.current_organization_id()));
create policy pos_mapping_read on public.pos_product_mappings for select to authenticated
 using(organization_id=(select public.current_organization_id()) and (select public.is_owner_or_manager()));

create function stock_authority.require_operator() returns uuid
language plpgsql security definer set search_path='' as $$
declare o uuid:=public.current_organization_id();
begin
 if auth.role() is distinct from 'authenticated' or auth.uid() is null
  or public.role_has_capability(auth.uid(),'inventory.adjust') is not true
  or not exists(select 1 from public.users u join public.organizations org on org.id=u.organization_id
    where u.id=auth.uid() and u.organization_id=o and u.role in ('owner','manager')
      and u.removed_at is null and org.deleted_at is null) then
  raise exception 'forbidden: Stock authority permission required' using errcode='42501';
 end if;
 return o;
end $$;

create function stock_authority.guard_item() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if exists(select 1 from public.stock_authorities a where a.inventory_item_id=old.id and a.anchor_at is not null) then
  if tg_op='DELETE' or new.organization_id is distinct from old.organization_id
    or new.canonical_item_id is distinct from old.canonical_item_id or new.room_id is distinct from old.room_id
    or new.unit is distinct from old.unit or new.removed_at is distinct from old.removed_at then
   raise exception 'conflict: Reconcile the stock authority before changing this product or pool' using errcode='23505';
  end if;
  if new.quantity_on_hand is distinct from old.quantity_on_hand and not exists(
    select 1 from stock_authority.write_permits p where p.transaction_id=txid_current() and p.item_id=old.id
      and p.delta=new.quantity_on_hand-old.quantity_on_hand) then
   raise exception 'conflict: This count is source-controlled; use Stock reconciliation' using errcode='23505';
  end if;
 end if;
 if tg_op='DELETE' then return old; end if;
 return new;
end $$;
create trigger stock_authority_final_guard before update or delete on public.inventory_items
 for each row execute function stock_authority.guard_item();

-- This invokes the existing ledger writer. The permit cannot outlive its transaction.
create function stock_authority.write_change(p_item uuid,p_delta integer,p_source public.inventory_change_source_t,
 p_effective timestamptz,p_evidence jsonb,p_actor uuid) returns uuid
language plpgsql security definer set search_path='' as $$
declare i public.inventory_items; v_id uuid;
begin
 select * into strict i from public.inventory_items where id=p_item for update;
 if p_delta=0 then return null; end if;
 if i.removed_at is not null or i.quantity_on_hand+p_delta<0 or p_effective is null
   or not isfinite(p_effective) or p_effective>clock_timestamp() then
  raise exception 'conflict: Verify stock and the original event time' using errcode='23505';
 end if;
 insert into stock_authority.write_permits values(txid_current(),p_item,p_delta);
 v_id:=public.apply_inventory_change(i.organization_id,p_item,p_delta,p_source,null,p_evidence::text,p_actor);
 delete from stock_authority.write_permits where transaction_id=txid_current() and item_id=p_item;
 update public.inventory_changes set source_effective_at=p_effective,
   consumption_subtype=case when p_evidence->>'kind'='sale' then 'sale'
     when p_evidence->>'kind' in ('waste','internal_consumption') then p_evidence->>'kind' end,
   consumption_eligible=coalesce(p_evidence->>'kind' in ('sale','waste','internal_consumption'),false)
   where id=v_id;
 return v_id;
end $$;

create function public.set_pos_product_mapping_v1(p_input jsonb) returns uuid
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
 if not found or i.canonical_item_id is null or nullif(i.unit,'') is null then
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

create function public.control_stock_authority_v1(p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare o uuid:=stock_authority.require_operator(); c public.source_connections; i public.inventory_items; m public.pos_product_mappings;
 a public.stock_authorities; v_request uuid:=(p_input->>'requestId')::uuid; v_action text:=p_input->>'action';
 h text:=encode(extensions.digest(p_input::text,'sha256'),'hex'); previous stock_authority.commands;
 q integer; at_time timestamptz; v_change uuid; result jsonb;
begin
 if jsonb_typeof(p_input) is distinct from 'object' or v_request is null or v_action not in ('shadow','activate','pause','recount','non_sale')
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

-- Source-owned POS effects: the complete immutable input is read from P14 intake,
-- never a caller-supplied tenant, mapping, anchor, prior quantity or stock delta.
create function public.commit_pos_source_v1(p_connection uuid,p_token uuid,p_intake uuid) returns jsonb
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

revoke all on function public.set_pos_product_mapping_v1(jsonb),public.control_stock_authority_v1(jsonb),public.commit_pos_source_v1(uuid,uuid,uuid)
 from public,anon,authenticated,service_role;
grant execute on function public.set_pos_product_mapping_v1(jsonb),public.control_stock_authority_v1(jsonb) to authenticated;
grant execute on function public.commit_pos_source_v1(uuid,uuid,uuid) to service_role;
-- Durable source claims are now mandatory even for shadow intake. No direct provider impersonation.
revoke execute on function public.record_pos_shadow_v1(uuid,text,uuid,uuid,jsonb) from service_role;
revoke insert on public.pos_shadow_observations from service_role;

create function stock_authority.receive_change(p_item uuid,p_delta integer,p_proof jsonb) returns uuid
language plpgsql security definer set search_path='' as $$
declare v_change uuid;
begin
 perform id from public.inventory_items where id=p_item for update;
 insert into stock_authority.write_permits values(txid_current(),p_item,p_delta);
 v_change:=public.apply_inventory_change_v2(p_item,p_delta,'vendor_delivery',p_proof);
 delete from stock_authority.write_permits where transaction_id=txid_current() and item_id=p_item;
 update public.inventory_changes set source_effective_at=clock_timestamp(),consumption_eligible=false where id=v_change;
 return v_change;
end $$;

CREATE OR REPLACE FUNCTION public.receive_matched_delivery(p_rec uuid, p_quantity integer, p_item uuid, p_canonical uuid, p_name text, p_zone uuid, p_stage_receiving boolean, p_proof jsonb, p_invoice uuid, p_expected_qty integer, p_reconcile_status reconcile_status_t)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_org uuid := current_organization_id();
  v_rec recommendations%rowtype;
  v_item inventory_items%rowtype;
  v_target uuid;
begin
  if auth.uid() is null or v_org is null
    or role_has_capability(auth.uid(), 'recommendation.lifecycle') is not true
    or role_has_capability(auth.uid(), 'inventory.adjust') is not true then
    raise exception 'forbidden: cannot receive deliveries';
  end if;
  if p_quantity is null or p_quantity <= 0 or p_stage_receiving is null then
    raise exception 'invalid: check the delivery quantity';
  end if;
  select * into v_rec from recommendations where id=p_rec
    and organization_id=v_org and status='awaiting_receipt' for update;
  if not found then raise exception 'conflict: selected delivery is no longer awaiting receipt'; end if;
  if p_expected_qty is distinct from coalesce(v_rec.expected_qty,p_quantity) then
    raise exception 'conflict: expected delivery quantity changed; refresh and try again';
  end if;
  -- The caller supplies the shared reconcileReceipt result. Validate its sign at
  -- the database boundary so direct RPC callers cannot suppress a discrepancy.
  if p_reconcile_status is null or p_reconcile_status='pending'
    or (p_reconcile_status='match' and p_quantity<>p_expected_qty)
    or (p_reconcile_status='short' and p_quantity>=p_expected_qty)
    or (p_reconcile_status='over' and p_quantity<=p_expected_qty) then
    raise exception 'invalid: delivery reconciliation does not match quantity';
  end if;
  if p_invoice is not null and not exists (select 1 from invoices where id=p_invoice and organization_id=v_org) then
    raise exception 'forbidden: invoice not found in org';
  end if;
  if p_item is not null then
    if v_rec.inventory_item_id is distinct from p_item then
      raise exception 'invalid: selected delivery does not match this inventory item';
    end if;
    select * into v_item from inventory_items where id=p_item and organization_id=v_org
      and removed_at is null for update;
    if not found then raise exception 'not found: delivery item'; end if;
    v_target := v_item.id;
    if p_stage_receiving and v_item.canonical_item_id is not null then
      v_target := create_inventory_item(v_item.canonical_item_id,v_item.display_name,0,
        'vendor_delivery'::inventory_change_source_t,v_item.zone_id);
    end if;
  else
    if p_canonical is null
      or (v_rec.inventory_item_id is not null and v_rec.canonical_item_id is null)
      or (v_rec.canonical_item_id is not null and v_rec.canonical_item_id<>p_canonical) then
      raise exception 'invalid: selected delivery does not match this product';
    end if;
    if p_zone is not null and not exists (select 1 from zones where id=p_zone and organization_id=v_org) then
      raise exception 'forbidden: zone not found in org';
    end if;
    v_target := create_inventory_item(p_canonical,p_name,0,'vendor_delivery'::inventory_change_source_t,p_zone);
  end if;
  perform stock_authority.receive_change(v_target,p_quantity,p_proof);
  perform rec_receive(p_rec,p_quantity,p_invoice,p_reconcile_status,p_expected_qty);
  return v_target;
end $function$
;
CREATE OR REPLACE FUNCTION public.receive_delivery_exception(p_recommendation uuid, p_kind text, p_usable_quantity integer, p_rejected_quantity integer, p_notes text, p_request_id text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_org uuid := current_organization_id();
  v_claim uuid; v_exception uuid; v_item inventory_items%rowtype;
  v_rec recommendations%rowtype; v_target uuid; v_expected integer;
  v_receipt jsonb; v_reconcile reconcile_status_t;
begin
  if auth.uid() is null or v_org is null or role_has_capability(auth.uid(), 'recommendation.lifecycle') is not true
    or role_has_capability(auth.uid(), 'inventory.adjust') is not true then
    raise exception 'forbidden: cannot receive deliveries';
  end if;
  if p_kind is null or p_kind not in ('partial', 'wrong_item', 'damaged')
    or p_usable_quantity is null or p_usable_quantity < 0
    or p_rejected_quantity is null or p_rejected_quantity < 0
    or p_usable_quantity > 100000 or p_rejected_quantity > 100000
    or length(coalesce(p_notes, '')) > 2000 then
    raise exception 'invalid: check the delivery quantities and note';
  end if;
  v_claim := mobile_write_claim('receiving_check_in', p_request_id);
  if v_claim is null then
    v_receipt := mobile_write_receipt('receiving_check_in', p_request_id);
    if v_receipt->>'recommendation_id' is distinct from p_recommendation::text
      or v_receipt->>'kind' is distinct from p_kind
      or (v_receipt->>'usable_quantity')::integer is distinct from p_usable_quantity
      or (v_receipt->>'rejected_quantity')::integer is distinct from p_rejected_quantity
      or v_receipt->>'notes' is distinct from coalesce(p_notes, '') then
      raise exception 'conflict: request belongs to a different delivery';
    end if;
    return v_receipt;
  end if;
  select * into v_rec from recommendations where id = p_recommendation
    and organization_id = v_org and status = 'awaiting_receipt' for update;
  if not found then raise exception 'conflict: delivery is no longer awaiting receipt'; end if;
  select * into v_item from inventory_items where id = v_rec.inventory_item_id
    and organization_id = v_org and removed_at is null for update;
  if not found then raise exception 'not found: delivery item'; end if;
  v_expected := coalesce(v_rec.expected_qty, p_usable_quantity + p_rejected_quantity);
  if (p_kind = 'wrong_item' and p_usable_quantity <> 0)
    or (p_kind = 'partial' and (p_usable_quantity >= v_expected or p_rejected_quantity <> 0))
    or (p_kind <> 'partial' and p_rejected_quantity = 0) then
    raise exception 'invalid: quantities do not match this delivery problem';
  end if;
  insert into delivery_exceptions (organization_id, recommendation_id, claim_id, kind,
    expected_quantity, usable_quantity, rejected_quantity, notes, created_by)
  values (v_org, p_recommendation, v_claim, p_kind, v_expected,
    p_usable_quantity, p_rejected_quantity, coalesce(p_notes, ''), auth.uid()) returning id into v_exception;
  if p_usable_quantity > 0 then
    v_target := v_item.id;
    if v_item.canonical_item_id is not null then
      v_target := create_inventory_item(p_canonical_item_id => v_item.canonical_item_id,
        p_display_name => v_item.display_name, p_initial_quantity => 0,
        p_source => 'vendor_delivery'::inventory_change_source_t, p_zone_id => v_item.zone_id);
    end if;
    perform stock_authority.receive_change(p_item => v_target, p_delta => p_usable_quantity,
      p_proof => '{"kind":"user_confirmed","ref_id":null}'::jsonb);
  end if;
  v_reconcile := case when p_usable_quantity = v_expected then 'match'::reconcile_status_t
    when p_usable_quantity < v_expected then 'short'::reconcile_status_t else 'over'::reconcile_status_t end;
  perform rec_receive(p_rec => p_recommendation, p_received_qty => p_usable_quantity,
    p_invoice => null, p_reconcile_status => v_reconcile, p_expected_qty => v_expected);
  v_receipt := jsonb_build_object('exception_id', v_exception, 'recommendation_id', p_recommendation,
    'kind', p_kind, 'usable_quantity', p_usable_quantity, 'rejected_quantity', p_rejected_quantity,
    'notes', coalesce(p_notes, ''));
  perform mobile_write_complete(v_claim, v_receipt);
  return v_receipt;
end $function$
;
create or replace function camera_attribution.stock_order_hold(p_result uuid,p_item uuid,
  out reason text,out blocking_result_id uuid)
language plpgsql security definer set search_path = '' as $$
declare r public.inference_results%rowtype; v_seen timestamptz; v_baseline timestamptz; v_created timestamptz;
begin
  select * into strict r from public.inference_results where id=p_result;
  select created_at into v_created from public.inventory_items where id=p_item
    and organization_id=r.organization_id and room_id=r.source_room_id and removed_at is null;
  if not found then reason:='inventory item not in source room'; return; end if;
  if exists(select 1 from public.stock_authorities a where a.inventory_item_id=p_item and a.anchor_at is not null) then
    reason:='POS-controlled stock: reconcile the observation without another sale deduction'; return;
  end if;
  v_seen:=least(r.captured_at,r.created_at);
  -- The row this reading just created is its own initial baseline, not a later count.
  if camera_attribution.is_new_product_creation(p_result,p_item) then v_created:=v_seen; end if;
  select greatest(v_created,max(case when ic.inference_result_id is null then ic.created_at
    else least(prior.captured_at,prior.created_at) end)) into v_baseline
    from public.inventory_changes ic left join public.inference_results prior
      on prior.id=ic.inference_result_id and prior.organization_id=r.organization_id
    where ic.organization_id=r.organization_id and ic.inventory_item_id=p_item
      and ic.inference_result_id is distinct from p_result
      -- A relative change adds or removes stock without counting it. Camera rows
      -- keep their own rule; manual, unknown and correction rows may be a count,
      -- except an Undo (undo_of_change_id), which only reverses one change.
      and (ic.inference_result_id is not null or not (ic.transfer_id is not null
        or ic.undo_of_change_id is not null
        or ic.source in ('purchased','grant_funded','vendor_delivery','internal_transfer',
          'transfer','customer_return','return','sample','kitchen_use','waste')));
  -- A confirmed count is a new baseline even when it changed no quantity.
  -- New receipts name every counted item. Older single-item counts retain their
  -- request identity; other old receipts prove only their changed lines.
  select greatest(v_baseline,max(sc.created_at)) into v_baseline
    from public.scan_commits sc
    where sc.organization_id=r.organization_id and sc.room_id=r.source_room_id
      and sc.created_at>v_baseline
      and case
        when pg_catalog.jsonb_typeof(sc.receipt->'counted_inventory_item_ids')='array'
          then sc.receipt->'counted_inventory_item_ids' ? p_item::text
        when pg_catalog.split_part(sc.request_id,':',1)='item-count'
          then lower(pg_catalog.split_part(sc.request_id,':',2))=p_item::text
        when pg_catalog.split_part(sc.request_id,':',1)='camera-review'
          then lower(pg_catalog.split_part(sc.request_id,':',3))=p_item::text
        else exists(select 1 from pg_catalog.jsonb_array_elements(
          case when pg_catalog.jsonb_typeof(sc.receipt->'applied')='array'
            then sc.receipt->'applied' else '[]'::jsonb end) line
          where lower(line->>'inventory_item_id')=p_item::text)
      end;
  if v_seen<v_baseline then reason:='stock changed after camera observation'; return; end if;
  select earlier.id into blocking_result_id from public.inference_results earlier
    where earlier.organization_id=r.organization_id and earlier.source_room_id=r.source_room_id
      and earlier.id<>r.id and earlier.status in ('pending','needs_review')
      and earlier.monitoring_config_revision=r.monitoring_config_revision
      and least(earlier.captured_at,earlier.created_at)>v_baseline
      and least(earlier.captured_at,earlier.created_at)<v_seen
      and ((earlier.summary->'catalog_selection'->>'status'='matched'
        and lower(earlier.summary->'catalog_selection'->>'inventory_item_id')=p_item::text)
        or exists(select 1 from pg_catalog.jsonb_array_elements(case
          when pg_catalog.jsonb_typeof(earlier.pending_deltas)='array' then earlier.pending_deltas else '[]'::jsonb end) d
          where lower(d->>'inventory_item_id')=p_item::text or lower(d->>'suggested_inventory_item_id')=p_item::text))
    order by least(earlier.captured_at,earlier.created_at),earlier.id
    limit 1;
  if blocking_result_id is not null then reason:='earlier camera movement needs review'; end if;
end $$;
revoke all on all functions in schema stock_authority from public,anon,authenticated,service_role;
commit;
