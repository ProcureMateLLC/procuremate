-- PM-670: authenticated native Clover authorization into the existing P14 store.
-- Ephemeral OAuth receipts only; no second source queue, credential or stock ledger.
begin;
set local lock_timeout='3s';
create table public.pos_oauth_states (
 state_hash text primary key check(state_hash ~ '^[a-f0-9]{64}$'),
 browser_hash text not null check(browser_hash ~ '^[a-f0-9]{64}$'),
 organization_id uuid not null references public.organizations(id) on delete cascade,
 user_id uuid not null references public.users(id) on delete cascade,
 provider text not null check(provider='clover'),
 consent jsonb not null,
 created_at timestamptz not null default clock_timestamp(),
 expires_at timestamptz not null default clock_timestamp()+interval '10 minutes',
 consumed_at timestamptz,
 binding_hash text,
 connection_id uuid references public.source_connections(id),
 connection_generation bigint
);
create index pos_oauth_expiry on public.pos_oauth_states(expires_at);
alter table public.pos_oauth_states enable row level security;
revoke all on public.pos_oauth_states from public,anon,authenticated,service_role;
comment on table public.pos_oauth_states is 'One-use POS OAuth state/browser hashes, explicit consent and expiring worker binding proof; never provider codes or credentials. No direct access.';

create function public.begin_clover_oauth_v1(p_state_hash text,p_browser_hash text,p_consent jsonb) returns void
language plpgsql security definer set search_path='' as $$
begin
 if auth.role() is distinct from 'authenticated' or public.is_owner_or_manager() is not true
  or not public.role_has_capability(auth.uid(),'inventory.adjust') or public.current_organization_id() is null then
  raise exception 'forbidden: POS operator required' using errcode='42501';
 end if;
 if p_state_hash is null or p_state_hash!~'^[a-f0-9]{64}$' or p_browser_hash is null or p_browser_hash!~'^[a-f0-9]{64}$'
  or p_consent is null or jsonb_typeof(p_consent) is distinct from 'object'
  or not(p_consent ?& array['version','environment','historyDays','ownAnalytics','sourceRights','acknowledged'])
  or p_consent-array['version','environment','historyDays','ownAnalytics','sourceRights','acknowledged']<>'{}'::jsonb
  or p_consent->>'version' is distinct from 'clover-consent-v1'
  or p_consent->>'environment' not in ('sandbox','north_america','europe','latin_america')
  or p_consent->>'environment' is null or p_consent->'historyDays' not in ('0'::jsonb,'30'::jsonb,'90'::jsonb)
  or p_consent->'ownAnalytics' is distinct from 'true'::jsonb or p_consent->'sourceRights' is distinct from 'true'::jsonb
  or p_consent->'acknowledged' is distinct from 'true'::jsonb then
  raise exception 'invalid: Explicit Clover source consent required' using errcode='22023';
 end if;
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(auth.uid()::text,670));
 delete from public.pos_oauth_states where expires_at<=clock_timestamp();
 if (select count(*) from public.pos_oauth_states where user_id=auth.uid())>=5 then
  raise exception 'conflict: Too many pending POS authorizations' using errcode='23505';
 end if;
 insert into public.pos_oauth_states(state_hash,browser_hash,organization_id,user_id,provider,consent)
 values(p_state_hash,p_browser_hash,public.current_organization_id(),auth.uid(),'clover',p_consent);
end $$;
create function public.consume_clover_oauth_v1(p_state_hash text,p_browser_hash text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_consent jsonb; v_proof text:=encode(extensions.gen_random_bytes(32),'hex');
begin
 if auth.role() is distinct from 'authenticated' or public.is_owner_or_manager() is not true
  or not public.role_has_capability(auth.uid(),'inventory.adjust') then
  raise exception 'forbidden: POS operator required' using errcode='42501';
 end if;
 update public.pos_oauth_states set consumed_at=clock_timestamp(),binding_hash=encode(extensions.digest(convert_to(v_proof,'UTF8'),'sha256'),'hex')
 where state_hash=p_state_hash and browser_hash=p_browser_hash and provider='clover'
  and organization_id=public.current_organization_id() and user_id=auth.uid() and expires_at>clock_timestamp() and consumed_at is null
 returning consent into v_consent;
 if v_consent is null then raise exception 'invalid: POS authorization expired or used' using errcode='22023'; end if;
 return jsonb_build_object('consent',v_consent,'proof',v_proof);
end $$;
revoke all on function public.begin_clover_oauth_v1(text,text,jsonb),public.consume_clover_oauth_v1(text,text) from public,anon,authenticated,service_role;
grant execute on function public.begin_clover_oauth_v1(text,text,jsonb),public.consume_clover_oauth_v1(text,text) to authenticated;

create function public.clover_assert_binding_v1(p_state_hash text,p_proof text) returns public.pos_oauth_states
language plpgsql security definer set search_path='' as $$
declare s public.pos_oauth_states;
begin
 if auth.role() is distinct from 'service_role' then raise exception 'forbidden: POS worker required' using errcode='42501'; end if;
 select * into s from public.pos_oauth_states where state_hash=p_state_hash for update;
 if not found or s.provider<>'clover' or s.consumed_at is null or s.expires_at<=clock_timestamp()
  or p_proof is null or s.binding_hash is distinct from encode(extensions.digest(convert_to(p_proof,'UTF8'),'sha256'),'hex')
  or not exists(select 1 from public.users u join public.organizations o on o.id=u.organization_id
   join public.role_capabilities r on r.role=u.role and r.capability='inventory.adjust' and r.granted
   where u.id=s.user_id and u.organization_id=s.organization_id and u.role in ('owner','manager') and u.removed_at is null and o.deleted_at is null) then
  raise exception 'forbidden: POS authorization unavailable' using errcode='42501';
 end if;
 return s;
end $$;
revoke all on function public.clover_assert_binding_v1(text,text) from public,anon,authenticated,service_role;

create function public.prepare_clover_source_v1(p_state_hash text,p_proof text,p_merchant text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare s public.pos_oauth_states; c public.source_connections; k text;
begin
 s:=public.clover_assert_binding_v1(p_state_hash,p_proof);
 if p_merchant is null or p_merchant!~'^[A-Za-z0-9_-]{1,100}$' then raise exception 'invalid: Verified merchant required' using errcode='22023'; end if;
 k:=(s.consent->>'environment')||':'||p_merchant;
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(k,670));
 if exists(select 1 from public.source_connections x where provider='clover' and account_key=k
  and organization_id<>s.organization_id and status<>'disconnected'
  and (status<>'pending' or exists(select 1 from public.source_credentials where connection_id=x.id)
   or exists(select 1 from public.pos_oauth_states where connection_id=x.id and expires_at>clock_timestamp()))) then
  raise exception 'conflict: Merchant already connected to another workspace' using errcode='23505';
 end if;
 if s.connection_id is not null then
  select * into c from public.source_connections where id=s.connection_id for update;
  if c.account_key is distinct from k or c.generation is distinct from s.connection_generation or c.status<>'pending' then
   raise exception 'conflict: POS authorization changed' using errcode='23505';
  end if;
 else
  select * into c from public.source_connections where organization_id=s.organization_id and provider='clover' and account_key=k for update;
  if found then
   if c.status='revocation_pending' then raise exception 'conflict: Resolve merchant revocation before reconnecting' using errcode='23505'; end if;
   update public.source_connections set operator_id=s.user_id,consent=s.consent,own_analytics=true,own_personalization=false,
    status='pending',generation=generation+1,lease_token=null,lease_until=null,last_error_code=null,
    checkpoint=case when consent=s.consent and own_analytics then checkpoint else '{}'::jsonb end,
    checkpoint_version=checkpoint_version+1,updated_at=clock_timestamp() where id=c.id returning * into c;
  else
   insert into public.source_connections(organization_id,operator_id,provider,purpose,account_key,consent,own_analytics,own_personalization,status)
    values(s.organization_id,s.user_id,'clover','pos',k,s.consent,true,false,'pending') returning * into c;
  end if;
  update public.pos_oauth_states set connection_id=c.id,connection_generation=c.generation where state_hash=s.state_hash;
 end if;
 return jsonb_build_object('connectionId',c.id,'organizationId',c.organization_id,'generation',c.generation);
end $$;
create function public.complete_clover_source_v1(p_state_hash text,p_proof text,p_connection uuid,p_generation bigint,p_client_id text,p_envelope jsonb) returns void
language plpgsql security definer set search_path='' as $$
declare s public.pos_oauth_states; c public.source_connections;
begin
 s:=public.clover_assert_binding_v1(p_state_hash,p_proof);
 select * into c from public.source_connections where id=s.connection_id for update;
 if not found or c.id is distinct from p_connection or c.generation is distinct from p_generation
  or c.generation is distinct from s.connection_generation or c.organization_id<>s.organization_id or c.operator_id<>s.user_id
  or c.provider<>'clover' or c.status<>'pending' or not c.own_analytics
  or p_client_id is null or p_client_id!~'^[A-Za-z0-9_-]{1,100}$' then
  raise exception 'forbidden: POS authorization changed' using errcode='42501';
 end if;
 perform public.source_credential_validate_v1(p_envelope);
 insert into public.source_credentials(connection_id,envelope) values(c.id,p_envelope)
  on conflict(connection_id) do update set envelope=excluded.envelope,version=source_credentials.version+1,updated_at=clock_timestamp();
 update public.source_connections set status='active',generation=generation+1,poll_attempts=0,next_poll_at=clock_timestamp(),
  checkpoint=case when checkpoint->>'clientId'=p_client_id then checkpoint else jsonb_build_object(
   'version','clover-source-v1','clientId',p_client_id,'fromMs',floor(extract(epoch from s.created_at)*1000)-(s.consent->>'historyDays')::bigint*86400000,
   'throughMs',null,'offset',0,'coverage','unverified') end, updated_at=clock_timestamp() where id=c.id;
 delete from public.pos_oauth_states where state_hash=s.state_hash;
end $$;
revoke all on function public.prepare_clover_source_v1(text,text,text),public.complete_clover_source_v1(text,text,uuid,bigint,text,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.prepare_clover_source_v1(text,text,text),public.complete_clover_source_v1(text,text,uuid,bigint,text,jsonb) to service_role;

-- A generic worker cannot invent the merchant/tenant authorization. Square is
-- unchanged here; its own native authorization packet will close that seam.
create or replace function public.source_credential_bind_v1(p_connection uuid,p_provider text,p_generation bigint,p_envelope jsonb) returns void
language plpgsql security definer set search_path='' as $$
declare c public.source_connections;
begin
 if auth.role() is distinct from 'service_role' or p_provider is distinct from 'square' then raise exception 'forbidden: Provider authorization required' using errcode='42501'; end if;
 select * into c from public.source_connections where id=p_connection and provider=p_provider for update;
 if not found or c.generation is distinct from p_generation or c.status not in ('pending','needs_reauth') or not c.own_analytics
  or not exists(select 1 from public.users u join public.role_capabilities r on r.role=u.role and r.capability='inventory.adjust' and r.granted
   join public.organizations o on o.id=u.organization_id where u.id=c.operator_id and u.organization_id=c.organization_id and u.role in ('owner','manager') and u.removed_at is null and o.deleted_at is null) then
  raise exception 'forbidden: Source authorization expired' using errcode='42501';
 end if;
 perform public.source_credential_validate_v1(p_envelope);
 insert into public.source_credentials(connection_id,envelope) values(c.id,p_envelope)
  on conflict(connection_id) do update set envelope=excluded.envelope,version=source_credentials.version+1,updated_at=clock_timestamp();
 update public.source_connections set status='active',generation=generation+1,lease_token=null,lease_until=null,last_error_code=null,updated_at=clock_timestamp() where id=c.id;
end $$;

create function public.clover_connections_v1() returns jsonb
language plpgsql security definer set search_path='' as $$
begin
 if auth.role() is distinct from 'authenticated' or public.is_owner_or_manager() is not true or not public.role_has_capability(auth.uid(),'inventory.adjust') then
  raise exception 'forbidden: POS operator required' using errcode='42501';
 end if;
 return coalesce((select jsonb_agg(jsonb_build_object('id',c.id,'merchantId',split_part(c.account_key,':',2),'environment',c.consent->>'environment',
  'status',c.status,'lastSuccessAt',c.last_success_at,'nextPollAt',case when c.poll_attempts>=5 then null else c.next_poll_at end,
  'error',case when c.poll_attempts>=5 then 'retry_exhausted' else c.last_error_code end,
  'pending',(select count(*) from public.source_intake where connection_id=c.id and state in ('pending','processing')),
  'review',(select count(*) from public.source_intake where connection_id=c.id and state='review'),
  'failed',(select count(*) from public.source_intake where connection_id=c.id and state='failed')) order by c.created_at,c.id)
  from public.source_connections c where c.organization_id=public.current_organization_id() and c.provider='clover' and c.consent->>'version'='clover-consent-v1'),'[]'::jsonb);
end $$;
revoke all on function public.clover_connections_v1() from public,anon,authenticated,service_role;
grant execute on function public.clover_connections_v1() to authenticated;

create function public.clover_source_control_v1(p_connection uuid,p_action text) returns void
language plpgsql security definer set search_path='' as $$
declare c public.source_connections;
begin
 c:=public.source_assert_operator_v1(p_connection);
 if c.provider<>'clover' or c.consent->>'version' is distinct from 'clover-consent-v1' then raise exception 'forbidden: Clover source unavailable' using errcode='42501'; end if;
 perform public.source_control_v1(c.id,p_action);
 if p_action in ('retry','resume') then
  update public.source_connections set poll_attempts=0,next_poll_at=clock_timestamp() where id=c.id;
 end if;
end $$;
revoke all on function public.clover_source_control_v1(uuid,text) from public,anon,authenticated,service_role;
grant execute on function public.clover_source_control_v1(uuid,text) to authenticated;

create function public.clover_due_work_v1() returns jsonb
language plpgsql security definer set search_path='' as $$
begin
 if auth.role() is distinct from 'service_role' then raise exception 'forbidden: POS worker required' using errcode='42501'; end if;
 return coalesce((select jsonb_agg(q.id order by q.next_poll_at,q.id) from
  (select c.id,c.next_poll_at from public.source_connections c join public.users u on u.id=c.operator_id and u.organization_id=c.organization_id
   join public.organizations o on o.id=c.organization_id
   where c.provider='clover' and c.status='active' and c.own_analytics and c.consent->>'version'='clover-consent-v1'
    and ((c.next_poll_at<=clock_timestamp() and c.poll_attempts<5) or exists(select 1 from public.source_intake i where i.connection_id=c.id and i.attempts<5
     and ((i.state='pending' and i.retry_at<=clock_timestamp()) or (i.state='processing' and i.lease_until<=clock_timestamp()))))
    and (c.lease_until is null or c.lease_until<=clock_timestamp()) and u.role in ('owner','manager') and u.removed_at is null and o.deleted_at is null
    and exists(select 1 from public.role_capabilities where role=u.role and capability='inventory.adjust' and granted)
    and exists(select 1 from public.source_credentials where connection_id=c.id)
   order by c.next_poll_at,c.id limit 10) q),'[]'::jsonb);
end $$;
create function public.clover_poll_v1(p_connection uuid,p_token uuid,p_phase text,p_error text default null) returns void
language plpgsql security definer set search_path='' as $$
declare c public.source_connections;
begin
 c:=public.source_assert_worker_v1(p_connection,p_token);
 if c.provider<>'clover' or c.status<>'active' or c.consent->>'version' is distinct from 'clover-consent-v1' then raise exception 'forbidden: Clover source inactive' using errcode='42501'; end if;
 if p_phase='begin' then
  if c.poll_attempts>=5 or c.next_poll_at is null or c.next_poll_at>clock_timestamp() then raise exception 'conflict: Clover poll not due' using errcode='23505'; end if;
  update public.source_connections set poll_attempts=poll_attempts+1,next_poll_at=clock_timestamp()+make_interval(secs=>least(3600,30*(2^(poll_attempts+1))::integer)) where id=c.id;
 elsif p_phase='finish' then
  if p_error is not null and p_error not in ('provider_unavailable','invalid_source','needs_reauth') then raise exception 'invalid: Safe poll error required' using errcode='22023'; end if;
  update public.source_connections set poll_attempts=case when p_error is null then 0 else poll_attempts end,
   next_poll_at=case when p_error='needs_reauth' or (p_error is not null and poll_attempts>=5) then null
    when p_error is not null then next_poll_at when (checkpoint->>'fromMs')::numeric>=floor(extract(epoch from clock_timestamp())*1000)-60000 then clock_timestamp()+interval '15 minutes'
    else clock_timestamp()+interval '1 second' end,
   last_error_code=case when p_error is not null and poll_attempts>=5 then 'retry_exhausted' else p_error end,
   status=case when p_error='needs_reauth' then 'needs_reauth' else status end,
   lease_token=null,lease_until=null,updated_at=clock_timestamp() where id=c.id;
 else raise exception 'invalid: Poll phase required' using errcode='22023'; end if;
end $$;
create function public.clover_mapping_units_v1(p_connection uuid,p_token uuid,p_catalog_ids text[]) returns jsonb
language plpgsql security definer set search_path='' as $$
declare c public.source_connections;
begin
 c:=public.source_assert_worker_v1(p_connection,p_token);
 if c.provider<>'clover' or c.status<>'active' or coalesce(array_length(p_catalog_ids,1),0)>500 then raise exception 'forbidden: Bounded Clover mappings required' using errcode='42501'; end if;
 return coalesce((select jsonb_agg(jsonb_build_object('merchantId',split_part(c.account_key,':',2),'itemId',m.catalog_id,'sourceUnit',m.from_unit,'mapping',null,'authority',null))
  from public.pos_product_mappings m join public.inventory_items i on i.id=m.inventory_item_id and i.organization_id=c.organization_id
  where m.connection_id=c.id and m.catalog_id=any(p_catalog_ids) and m.variant_key=m.catalog_id and i.unit=m.to_unit and i.removed_at is null),'[]'::jsonb);
end $$;
create function public.clover_review_hint_v1(p_connection uuid,p_token uuid,p_intake uuid) returns void
language plpgsql security definer set search_path='' as $$
declare c public.source_connections;
begin
 c:=public.source_assert_worker_v1(p_connection,p_token);
 if c.provider<>'clover' or c.status<>'active' then raise exception 'forbidden: Clover source inactive' using errcode='42501'; end if;
 update public.source_intake set state='review',last_error_code='invalid_source',lease_token=null,lease_until=null,
  receipt=jsonb_build_object('version','clover-uncompleted-v1','reason','authoritative_order_not_completed')
  where id=p_intake and connection_id=c.id and organization_id=c.organization_id and state='processing'
   and lease_token=p_token and lease_until>clock_timestamp() and payload->>'version'='clover-order-hint-v1';
 if not found then raise exception 'forbidden: Clover hint unavailable' using errcode='42501'; end if;
end $$;
revoke all on function public.clover_due_work_v1(),public.clover_poll_v1(uuid,uuid,text,text),public.clover_mapping_units_v1(uuid,uuid,text[]),public.clover_review_hint_v1(uuid,uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function public.clover_due_work_v1(),public.clover_poll_v1(uuid,uuid,text,text),public.clover_mapping_units_v1(uuid,uuid,text[]),public.clover_review_hint_v1(uuid,uuid,uuid) to service_role;
commit;
