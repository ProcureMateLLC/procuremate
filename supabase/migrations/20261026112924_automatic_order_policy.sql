-- PM-682 / C16: policy authorization only, never reserves exposure or places an order.
-- Additive. Forward rollback: pause/revoke RPC first; preserve audit, then remove new objects.
begin;
set local lock_timeout = '3s';
create table public.automatic_order_policies (
 organization_id uuid primary key references public.organizations(id) on delete cascade,
 revision integer not null check(revision>0),
 mode text not null default 'off' check(mode in ('off','recommend','automatic')),
 config jsonb not null,
 bindings jsonb not null,
 updated_by uuid references public.users(id) on delete set null,
 updated_at timestamptz not null default clock_timestamp(),
 authorized_by uuid references public.users(id) on delete set null,
 authorized_at timestamptz
);
alter table public.automatic_order_policies enable row level security;
revoke all on public.automatic_order_policies from public,anon,authenticated,service_role;
grant select on public.automatic_order_policies to authenticated,service_role;
create policy automatic_policy_admin_read on public.automatic_order_policies for select to authenticated
 using (exists(select 1 from public.users u join public.organizations o on o.id=u.organization_id
 where u.id=(select auth.uid()) and u.organization_id=automatic_order_policies.organization_id
 and u.role in ('owner','manager') and u.removed_at is null and o.deleted_at is null));
comment on table public.automatic_order_policies is 'C16 v1: one versioned policy and shared currency budget per org. Default off. P36 must atomically revalidate policy/authority/cycle/exposure; this table is not an executor or reservation ledger.';

create function public.automatic_policy_config_valid_v1(c jsonb) returns boolean
language plpgsql stable set search_path='' as $$
declare r jsonb; k text; v text; keys text[]; count_rules integer;
begin
 keys:=array['version','currency','exponent','perOrderLimitMinor','periodLimitMinor','timezone','reset','maxOrdersPerPeriod','cooldownSeconds','maxStockAgeSeconds','maxQuoteAgeSeconds','maxAuthorityAgeSeconds','maxExposureAgeSeconds','rules'];
 if c is null or jsonb_typeof(c)<>'object' or not(c ?& keys) or c-keys<>'{}'::jsonb
  or octet_length(c::text)>65536 or c->>'version' is distinct from 'automatic-policy-v1'
  or c->>'currency'!~'^[A-Z]{3}$' or c->>'reset' not in ('calendar_day','calendar_month')
  or not exists(select 1 from pg_catalog.pg_timezone_names where name=c->>'timezone') then return false; end if;
 foreach k in array array['version','currency','timezone','reset','perOrderLimitMinor','periodLimitMinor'] loop
  if jsonb_typeof(c->k) is distinct from 'string' then return false; end if;
 end loop;
 foreach k in array array['perOrderLimitMinor','periodLimitMinor'] loop
  if c->>k!~'^[1-9][0-9]{0,37}$' then return false; end if;
 end loop;
 if (c->>'perOrderLimitMinor')::numeric>(c->>'periodLimitMinor')::numeric then return false; end if;
 foreach k in array array['exponent','maxOrdersPerPeriod','cooldownSeconds','maxStockAgeSeconds','maxQuoteAgeSeconds','maxAuthorityAgeSeconds','maxExposureAgeSeconds'] loop
  if jsonb_typeof(c->k) is distinct from 'number' or c->>k!~'^(0|[1-9][0-9]{0,8})$' then return false; end if;
 end loop;
 if (c->>'exponent')::int not between 0 and 18 or (c->>'maxOrdersPerPeriod')::int not between 1 and 10000
  or (c->>'cooldownSeconds')::int not between 0 and 31536000
  or (c->>'maxStockAgeSeconds')::int not between 1 and 2592000
  or (c->>'maxQuoteAgeSeconds')::int not between 1 and 86400
  or (c->>'maxAuthorityAgeSeconds')::int not between 1 and 3600
  or (c->>'maxExposureAgeSeconds')::int not between 1 and 3600
  or jsonb_typeof(c->'rules') is distinct from 'array' then return false; end if;
 count_rules:=jsonb_array_length(c->'rules');
 if count_rules not between 1 and 50 then return false; end if;
 if (select count(distinct (x->>'roomId',x->>'productId')) from jsonb_array_elements(c->'rules') x)<>count_rules then return false; end if;
 keys:=array['inventoryItemId','productId','roomId','variant','baseUnit','condition','thresholdUnits','targetUnits','maxPacks','allowedSellerIds','payerConnectionId','destinationId'];
 for r in select * from jsonb_array_elements(c->'rules') loop
  if jsonb_typeof(r)<>'object' or not(r ?& keys) or r-keys<>'{}'::jsonb then return false; end if;
  foreach k in array keys loop
   if k<>'allowedSellerIds' and jsonb_typeof(r->k) is distinct from 'string' then return false; end if;
  end loop;
  foreach k in array array['inventoryItemId','productId','roomId','payerConnectionId','destinationId'] loop
   if r->>k!~'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$' then return false; end if;
  end loop;
  foreach k in array array['variant','baseUnit'] loop
   if length(r->>k) not between 1 and 200 or btrim(r->>k) is distinct from r->>k then return false; end if;
  end loop;
  foreach k in array array['thresholdUnits','targetUnits'] loop
   v:=r->>k;
   if v!~'^(0|[1-9][0-9]*)(\.[0-9]*[1-9])?$' or length(replace(v,'.',''))>38 or length(split_part(v,'.',2))>18 then return false; end if;
  end loop;
  if (r->>'targetUnits')::numeric <= (r->>'thresholdUnits')::numeric or r->>'maxPacks'!~'^[1-9][0-9]{0,37}$'
   or r->>'condition' not in ('new','used','refurbished') or jsonb_typeof(r->'allowedSellerIds') is distinct from 'array'
   or jsonb_array_length(r->'allowedSellerIds') not between 1 and 25 then return false; end if;
  if exists(select 1 from jsonb_array_elements(r->'allowedSellerIds') x where jsonb_typeof(x)<>'string'
    or length(x#>>'{}') not between 1 and 200 or btrim(x#>>'{}') is distinct from x#>>'{}') then return false; end if;
 end loop;
 return true;
exception when others then return false;
end $$;

-- Private helper: validates existing tenant-owned resources and binds their current content.
-- Called under the operator RPC only. No credential, address or source content is returned.
create function public.automatic_policy_bindings_v1(p_org uuid,c jsonb) returns jsonb
language plpgsql stable set search_path='' as $$
declare r jsonb; v_item public.inventory_items; v_room public.rooms; v_location public.locations;
 v_connection public.retailer_connections; v_bindings jsonb:='{}'; v_fingerprint text;
begin
 for r in select * from jsonb_array_elements(c->'rules') loop
  select * into v_item from public.inventory_items where id=(r->>'inventoryItemId')::uuid and organization_id=p_org and removed_at is null;
  select * into v_room from public.rooms where id=v_item.room_id and organization_id=p_org;
  select * into v_location from public.locations where id=(r->>'destinationId')::uuid and organization_id=p_org;
  select * into v_connection from public.retailer_connections where id=(r->>'payerConnectionId')::uuid and organization_id=p_org and status='active';
  if v_item.id is null or v_room.id is null or v_location.id is null or v_connection.id is null
   or coalesce(v_item.canonical_item_id,v_item.id)<>(r->>'productId')::uuid or v_item.room_id<>(r->>'roomId')::uuid
   or v_room.location_id<>v_location.id or nullif(btrim(v_item.unit),'') is distinct from r->>'baseUnit'
   or nullif(btrim(v_connection.external_ref),'') is null
   or exists(select 1 from public.retailer_connections x where x.provider=v_connection.provider and x.external_ref=v_connection.external_ref and x.organization_id<>p_org)
   or nullif(btrim(coalesce(v_location.ship_to_name,v_location.name)),'') is null
   or nullif(btrim(v_location.address_line1),'') is null or nullif(btrim(v_location.city),'') is null
   or nullif(btrim(v_location.state),'') is null or nullif(btrim(v_location.postal_code),'') is null
   or nullif(btrim(v_location.phone),'') is null then
    raise exception using errcode='22023',message='Policy product, pool, payer or address needs verification';
  end if;
  v_fingerprint:=encode(sha256(convert_to(jsonb_build_array(v_item.id,v_item.canonical_item_id,v_item.room_id,v_item.unit,
    v_connection.id,v_connection.provider,v_connection.retailer,v_connection.external_ref,
    v_location.id,v_location.ship_to_name,v_location.name,v_location.address_line1,v_location.address_line2,
    v_location.city,v_location.state,v_location.postal_code,v_location.phone)::text,'UTF8')),'hex');
  v_bindings:=v_bindings||jsonb_build_object(r->>'inventoryItemId',v_fingerprint);
 end loop;
 return v_bindings;
end $$;

create function public.mutate_automatic_policy_v1(p_expected_revision integer,p_command jsonb)
returns public.automatic_order_policies language plpgsql security definer set search_path='' as $$
declare v_user public.users; v_policy public.automatic_order_policies; v_before jsonb; v_config jsonb;
 v_bindings jsonb; v_action text:=p_command->>'action'; v_mode text; v_org uuid;
begin
 select u.* into v_user from public.users u join public.organizations o on o.id=u.organization_id
  where u.id=auth.uid() and u.removed_at is null and o.deleted_at is null and u.role in ('owner','manager') for share of u,o;
 if v_user.id is null then raise exception using errcode='42501',message='Only active owners and managers can change automatic policies'; end if;
 v_org:=v_user.organization_id;
 if p_expected_revision is null or p_expected_revision<0 or p_command is null or jsonb_typeof(p_command)<>'object'
  or octet_length(p_command::text)>70000 then raise exception using errcode='22023',message='Invalid policy command'; end if;
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_org::text,682));
 select * into v_policy from public.automatic_order_policies where organization_id=v_org for update;
 if coalesce(v_policy.revision,0)<>p_expected_revision then raise exception using errcode='40001',message='Policy changed; reload before continuing'; end if;
 v_before:=to_jsonb(v_policy);
 if v_action='save' then
  if p_command-array['action','config']<>'{}'::jsonb or not public.automatic_policy_config_valid_v1(p_command->'config') then
   raise exception using errcode='22023',message='Invalid bounded policy'; end if;
  v_config:=p_command->'config';v_bindings:=public.automatic_policy_bindings_v1(v_org,v_config);v_mode:='off';
 elsif v_action='enable' then
  if v_policy.organization_id is null or p_command-array['action','mode','consent']<>'{}'::jsonb
   or p_command->'consent' is distinct from 'true'::jsonb or p_command->>'mode' is null or p_command->>'mode' not in ('recommend','automatic') then
   raise exception using errcode='22023',message='Explicit policy consent required'; end if;
  v_config:=v_policy.config;v_bindings:=public.automatic_policy_bindings_v1(v_org,v_config);
  if v_bindings<>v_policy.bindings then raise exception using errcode='40001',message='Policy resources changed; edit and review again'; end if;
  v_mode:=p_command->>'mode';
 elsif v_action='pause' then
  if v_policy.organization_id is null or p_command-array['action']<>'{}'::jsonb then raise exception using errcode='22023',message='Invalid pause'; end if;
  v_config:=v_policy.config;v_bindings:=v_policy.bindings;v_mode:='off';
 else raise exception using errcode='22023',message='Invalid policy action'; end if;
 insert into public.automatic_order_policies(organization_id,revision,mode,config,bindings,updated_by,updated_at,authorized_by,authorized_at)
 values(v_org,p_expected_revision+1,v_mode,v_config,v_bindings,v_user.id,clock_timestamp(),
   case when v_action='enable' then v_user.id end,case when v_action='enable' then clock_timestamp() end)
 on conflict(organization_id) do update set revision=excluded.revision,mode=excluded.mode,config=excluded.config,bindings=excluded.bindings,
  updated_by=excluded.updated_by,updated_at=excluded.updated_at,authorized_by=excluded.authorized_by,authorized_at=excluded.authorized_at
 returning * into v_policy;
 insert into public.audit_log(organization_id,actor_user_id,actor_email,actor_role,action,target_type,target_id,source,metadata)
 values(v_org,v_user.id,v_user.email,v_user.role,'update','automatic_order_policy',v_org::text,'manual',
  jsonb_build_object('contract','automatic-policy-v1','operation',v_action,'before',v_before,'after',to_jsonb(v_policy)));
 return v_policy;
end $$;
revoke all on function public.automatic_policy_config_valid_v1(jsonb),public.automatic_policy_bindings_v1(uuid,jsonb),public.mutate_automatic_policy_v1(integer,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.mutate_automatic_policy_v1(integer,jsonb) to authenticated;
commit;
