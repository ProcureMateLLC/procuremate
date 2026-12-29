-- PM-664: purpose-limited repeat profiles over C04, plus each manager's own pins/hides.
begin;
create table public.repeat_purchase_preferences (
 organization_id uuid not null references public.organizations(id),
 user_id uuid not null references public.users(id),
 product_id uuid not null references public.canonical_items(id),
 preference text not null check(preference in ('normal','pinned','hidden')),
 updated_at timestamptz not null default now(),
 primary key(organization_id,user_id,product_id)
);
alter table public.repeat_purchase_preferences enable row level security;
revoke all on public.repeat_purchase_preferences from public,anon,authenticated,service_role;
grant select on public.repeat_purchase_preferences to authenticated;
create policy repeat_preferences_own_read on public.repeat_purchase_preferences for select to authenticated
 using(organization_id=public.current_organization_id() and user_id=auth.uid());

create function public.set_repeat_preference_v1(p_product uuid,p_preference text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_org uuid:=public.current_organization_id();
begin
 if auth.role() is distinct from 'authenticated' or auth.uid() is null or v_org is null or not public.is_owner_or_manager()
  or not exists(select 1 from public.users u join public.organizations o on o.id=u.organization_id
   where u.id=auth.uid() and u.organization_id=v_org and u.removed_at is null and o.deleted_at is null) then
  raise exception using errcode='42501',message='forbidden: Repeat preferences unavailable'; end if;
 if p_preference is null or p_preference not in ('normal','pinned','hidden') then
  raise exception using errcode='22023',message='invalid: Repeat preference'; end if;
 if not exists(select 1 from public.inventory_items where organization_id=v_org and canonical_item_id=p_product and removed_at is null) then
  raise exception using errcode='42501',message='forbidden: Product unavailable'; end if;
 insert into public.repeat_purchase_preferences(organization_id,user_id,product_id,preference)
 values(v_org,auth.uid(),p_product,p_preference) on conflict(organization_id,user_id,product_id)
 do update set preference=excluded.preference,updated_at=now();
 return jsonb_build_object('productId',p_product,'preference',p_preference);
end $$;

create function public.load_repeat_purchases_v1(p_org uuid,p_request jsonb) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare v_validated jsonb; v_facts jsonb; v_preferences jsonb;
begin
 -- C04 authenticates the tenant and validates every requested scope.
 v_validated:=public.load_spend_metrics_v1(p_org,p_request);
 if p_request->>'dateBasis' is distinct from 'purchase_business_date' or p_request->>'amountBasis' is distinct from 'gross'
  or p_request->>'cursor' is not null then
  raise exception using errcode='22023',message='invalid: Repeat purchase scope'; end if;
 with recursive rows as materialized (
  select * from public.spend_metric_rows_v1(p_org,p_request)
 ), facts as (
  select s.id,s.original_event_id,coalesce(e.own_personalization,false) allowed
  from public.spend_events s left join public.purchase_source_claims c on c.id=s.claim_id and c.organization_id=p_org
  left join public.purchase_evidence e on e.id=(c.receipt->>'evidenceId')::uuid and e.claim_id=c.id and e.organization_id=p_org
  where s.organization_id=p_org and s.verification_state='verified'
 ), ancestry as (
  select f.id root_id,f.id from facts f where f.original_event_id is null
  union all select a.root_id,f.id from ancestry a join facts f on f.original_event_id=a.id
 ), allowed_roots as (
  -- A scoped profile must not forget an out-of-scope or restricted correction.
  select a.root_id,bool_and(f.allowed and coalesce(r.eligible,false)) allowed
  from ancestry a join facts f on f.id=a.id left join rows r on r.id=f.id group by a.root_id
 ), rights as (
  select a.id,r.allowed from ancestry a join allowed_roots r on r.root_id=a.root_id
 ) select coalesce(jsonb_agg(r.value order by r.id),'[]') into v_facts
 from rows r join rights on rights.id=r.id and rights.allowed
 where r.eligible and (r.value->>'originalEventId' is not null or exists(select 1 from public.inventory_items i where i.id=(r.value->>'inventoryItemId')::uuid
  and i.organization_id=p_org and i.removed_at is null and i.canonical_item_id=(r.value->>'productId')::uuid));
 select coalesce(jsonb_agg(jsonb_build_object('productId',product_id,'preference',preference) order by product_id),'[]')
 into v_preferences from public.repeat_purchase_preferences where organization_id=p_org and user_id=auth.uid()
  and product_id::text in (select f->>'productId' from jsonb_array_elements(v_facts) f);
 return jsonb_build_object('version','repeat-purchases-v1','organizationId',p_org,'facts',v_facts,'preferences',v_preferences);
end $$;
revoke all on function public.load_repeat_purchases_v1(uuid,jsonb),public.set_repeat_preference_v1(uuid,text) from public,anon,authenticated,service_role;
grant execute on function public.load_repeat_purchases_v1(uuid,jsonb),public.set_repeat_preference_v1(uuid,text) to authenticated;
commit;
