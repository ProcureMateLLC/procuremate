-- PM-671 native Square: reuse protected P14 storage and one-use authorization.
begin;
set local lock_timeout='3s';
alter table public.pos_oauth_states drop constraint pos_oauth_states_provider_check;
alter table public.pos_oauth_states add constraint pos_oauth_states_provider_check check(provider in ('clover','square'));
create function public.begin_square_oauth_v1(p_state_hash text,p_browser_hash text,p_consent jsonb) returns void
language plpgsql security definer set search_path='' as $$
begin
 if auth.role() is distinct from 'authenticated' or public.is_owner_or_manager() is not true
  or not public.role_has_capability(auth.uid(),'inventory.adjust') or public.current_organization_id() is null then
  raise exception 'forbidden: POS operator required' using errcode='42501';
 end if;
 if p_state_hash is null or p_state_hash!~'^[a-f0-9]{64}$' or p_browser_hash is null or p_browser_hash!~'^[a-f0-9]{64}$'
  or p_consent is null or jsonb_typeof(p_consent) is distinct from 'object'
  or not(p_consent ?& array['version','environment','historyDays','locationIds','ownAnalytics','sourceRights','acknowledged'])
  or p_consent-array['version','environment','historyDays','locationIds','ownAnalytics','sourceRights','acknowledged']<>'{}'::jsonb
  or p_consent->>'version' is distinct from 'square-consent-v1'
  or p_consent->>'environment' not in ('sandbox','production')
  or p_consent->>'environment' is null or p_consent->'historyDays' not in ('0'::jsonb,'30'::jsonb,'90'::jsonb)
  or p_consent->'ownAnalytics' is distinct from 'true'::jsonb or p_consent->'sourceRights' is distinct from 'true'::jsonb
  or p_consent->'acknowledged' is distinct from 'true'::jsonb then
  raise exception 'invalid: Explicit Square source consent required' using errcode='22023';
 end if;
 if jsonb_typeof(p_consent->'locationIds') is distinct from 'array' then raise exception 'invalid: Selected locations required' using errcode='22023'; end if;
 if jsonb_array_length(p_consent->'locationIds') not between 1 and 10
  or exists(select 1 from jsonb_array_elements(p_consent->'locationIds') v where jsonb_typeof(v)<>'string' or (v#>>'{}')!~'^[A-Za-z0-9_-]{1,192}$')
  or (select count(distinct v) from jsonb_array_elements(p_consent->'locationIds') v)<>jsonb_array_length(p_consent->'locationIds') then
  raise exception 'invalid: Unique selected locations required' using errcode='22023'; end if;
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(auth.uid()::text,671));
 delete from public.pos_oauth_states where expires_at<=clock_timestamp();
 if (select count(*) from public.pos_oauth_states where user_id=auth.uid())>=5 then
  raise exception 'conflict: Too many pending POS authorizations' using errcode='23505';
 end if;
 insert into public.pos_oauth_states(state_hash,browser_hash,organization_id,user_id,provider,consent)
 values(p_state_hash,p_browser_hash,public.current_organization_id(),auth.uid(),'square',p_consent);
end $$;
create function public.consume_square_oauth_v1(p_state_hash text,p_browser_hash text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_consent jsonb; v_proof text:=encode(extensions.gen_random_bytes(32),'hex');
begin
 if auth.role() is distinct from 'authenticated' or public.is_owner_or_manager() is not true
  or not public.role_has_capability(auth.uid(),'inventory.adjust') then
  raise exception 'forbidden: POS operator required' using errcode='42501';
 end if;
 update public.pos_oauth_states set consumed_at=clock_timestamp(),binding_hash=encode(extensions.digest(convert_to(v_proof,'UTF8'),'sha256'),'hex')
 where state_hash=p_state_hash and browser_hash=p_browser_hash and provider='square'
  and organization_id=public.current_organization_id() and user_id=auth.uid() and expires_at>clock_timestamp() and consumed_at is null
 returning consent into v_consent;
 if v_consent is null then raise exception 'invalid: POS authorization expired or used' using errcode='22023'; end if;
 return jsonb_build_object('consent',v_consent,'proof',v_proof);
end $$;
revoke all on function public.begin_square_oauth_v1(text,text,jsonb),public.consume_square_oauth_v1(text,text) from public,anon,authenticated,service_role;
grant execute on function public.begin_square_oauth_v1(text,text,jsonb),public.consume_square_oauth_v1(text,text) to authenticated;

create function public.square_assert_binding_v1(p_state_hash text,p_proof text) returns public.pos_oauth_states
language plpgsql security definer set search_path='' as $$
declare s public.pos_oauth_states;
begin
 if auth.role() is distinct from 'service_role' then raise exception 'forbidden: POS worker required' using errcode='42501'; end if;
 select * into s from public.pos_oauth_states where state_hash=p_state_hash for update;
 if not found or s.provider<>'square' or s.consumed_at is null or s.expires_at<=clock_timestamp()
  or p_proof is null or s.binding_hash is distinct from encode(extensions.digest(convert_to(p_proof,'UTF8'),'sha256'),'hex')
  or not exists(select 1 from public.users u join public.organizations o on o.id=u.organization_id
   join public.role_capabilities r on r.role=u.role and r.capability='inventory.adjust' and r.granted
   where u.id=s.user_id and u.organization_id=s.organization_id and u.role in ('owner','manager') and u.removed_at is null and o.deleted_at is null) then
  raise exception 'forbidden: POS authorization unavailable' using errcode='42501';
 end if;
 return s;
end $$;
revoke all on function public.square_assert_binding_v1(text,text) from public,anon,authenticated,service_role;

create function public.prepare_square_source_v1(p_state_hash text,p_proof text,p_merchant text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare s public.pos_oauth_states; c public.source_connections; k text;
begin
 s:=public.square_assert_binding_v1(p_state_hash,p_proof);
 if p_merchant is null or p_merchant!~'^[A-Za-z0-9_-]{1,192}$' then raise exception 'invalid: Verified merchant required' using errcode='22023'; end if;
 k:=(s.consent->>'environment')||':'||p_merchant;
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(k,671));
 if exists(select 1 from public.source_connections x where provider='square' and account_key=k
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
  select * into c from public.source_connections where organization_id=s.organization_id and provider='square' and account_key=k for update;
  if found then
   if c.status='revocation_pending' then raise exception 'conflict: Resolve merchant revocation before reconnecting' using errcode='23505'; end if;
   update public.source_connections set operator_id=s.user_id,consent=s.consent,own_analytics=true,own_personalization=false,
    status='pending',generation=generation+1,lease_token=null,lease_until=null,last_error_code=null,
    checkpoint=case when consent=s.consent and own_analytics then checkpoint else '{}'::jsonb end,
    checkpoint_version=checkpoint_version+1,updated_at=clock_timestamp() where id=c.id returning * into c;
  else
   insert into public.source_connections(organization_id,operator_id,provider,purpose,account_key,consent,own_analytics,own_personalization,status)
    values(s.organization_id,s.user_id,'square','pos',k,s.consent,true,false,'pending') returning * into c;
  end if;
  update public.pos_oauth_states set connection_id=c.id,connection_generation=c.generation where state_hash=s.state_hash;
 end if;
 return jsonb_build_object('connectionId',c.id,'organizationId',c.organization_id,'generation',c.generation);
end $$;
create function public.complete_square_source_v1(p_state_hash text,p_proof text,p_connection uuid,p_generation bigint,p_client_id text,p_envelope jsonb) returns void
language plpgsql security definer set search_path='' as $$
declare s public.pos_oauth_states; c public.source_connections;
begin
 s:=public.square_assert_binding_v1(p_state_hash,p_proof);
 select * into c from public.source_connections where id=s.connection_id for update;
 if not found or c.id is distinct from p_connection or c.generation is distinct from p_generation
  or c.generation is distinct from s.connection_generation or c.organization_id<>s.organization_id or c.operator_id<>s.user_id
  or c.provider<>'square' or c.status<>'pending' or not c.own_analytics
  or p_client_id is null or p_client_id!~'^[A-Za-z0-9_-]{1,192}$' then
  raise exception 'forbidden: POS authorization changed' using errcode='42501';
 end if;
 perform public.source_credential_validate_v1(p_envelope);
 insert into public.source_credentials(connection_id,envelope) values(c.id,p_envelope)
  on conflict(connection_id) do update set envelope=excluded.envelope,version=source_credentials.version+1,updated_at=clock_timestamp();
 update public.source_connections set status='active',generation=generation+1,poll_attempts=0,next_poll_at=clock_timestamp(),
  checkpoint=case when checkpoint->>'clientId'=p_client_id then checkpoint else jsonb_build_object(
   'version','square-source-v1','clientId',p_client_id,'fromMs',floor(extract(epoch from s.created_at)*1000)-(s.consent->>'historyDays')::bigint*86400000,
   'coverage','unverified') end || jsonb_build_object('authorizedAt',clock_timestamp()), updated_at=clock_timestamp() where id=c.id;
 delete from public.pos_oauth_states where state_hash=s.state_hash;
end $$;
revoke all on function public.prepare_square_source_v1(text,text,text),public.complete_square_source_v1(text,text,uuid,bigint,text,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.prepare_square_source_v1(text,text,text),public.complete_square_source_v1(text,text,uuid,bigint,text,jsonb) to service_role;

create function public.square_connections_v1() returns jsonb
language plpgsql security definer set search_path='' as $$
begin
 if auth.role() is distinct from 'authenticated' or public.is_owner_or_manager() is not true or not public.role_has_capability(auth.uid(),'inventory.adjust') then
  raise exception 'forbidden: POS operator required' using errcode='42501';
 end if;
 return coalesce((select jsonb_agg(jsonb_build_object('id',c.id,'merchantId',split_part(c.account_key,':',2),'environment',c.consent->>'environment',
  'locationIds',c.consent->'locationIds','status',c.status,'lastSuccessAt',c.last_success_at,'nextPollAt',case when c.poll_attempts>=5 then null else c.next_poll_at end,
  'error',case when c.poll_attempts>=5 then 'retry_exhausted' else c.last_error_code end,
  'pending',(select count(*) from public.source_intake where connection_id=c.id and state in ('pending','processing')),
  'review',(select count(*) from public.source_intake where connection_id=c.id and state='review'),
  'failed',(select count(*) from public.source_intake where connection_id=c.id and state='failed')) order by c.created_at,c.id)
  from public.source_connections c where c.organization_id=public.current_organization_id() and c.provider='square' and c.consent->>'version'='square-consent-v1'),'[]'::jsonb);
end $$;
revoke all on function public.square_connections_v1() from public,anon,authenticated,service_role;
grant execute on function public.square_connections_v1() to authenticated;

create function public.square_source_control_v1(p_connection uuid,p_action text) returns void
language plpgsql security definer set search_path='' as $$
declare c public.source_connections;
begin
 c:=public.source_assert_operator_v1(p_connection);
 if c.provider<>'square' or c.consent->>'version' is distinct from 'square-consent-v1' then raise exception 'forbidden: Square source unavailable' using errcode='42501'; end if;
 perform public.source_control_v1(c.id,p_action);
 if p_action in ('retry','resume') then
  update public.source_connections set poll_attempts=0,next_poll_at=clock_timestamp() where id=c.id;
 end if;
end $$;
revoke all on function public.square_source_control_v1(uuid,text) from public,anon,authenticated,service_role;
grant execute on function public.square_source_control_v1(uuid,text) to authenticated;

create function public.square_due_work_v1() returns jsonb
language plpgsql security definer set search_path='' as $$
begin
 if auth.role() is distinct from 'service_role' then raise exception 'forbidden: POS worker required' using errcode='42501'; end if;
 return coalesce((select jsonb_agg(q.id order by q.next_poll_at,q.id) from
  (select c.id,c.next_poll_at from public.source_connections c join public.users u on u.id=c.operator_id and u.organization_id=c.organization_id
   join public.organizations o on o.id=c.organization_id
   where c.provider='square' and c.status='active' and c.own_analytics and c.consent->>'version'='square-consent-v1'
    and ((c.next_poll_at<=clock_timestamp() and c.poll_attempts<5) or exists(select 1 from public.source_intake i where i.connection_id=c.id and i.attempts<5
     and ((i.state='pending' and i.retry_at<=clock_timestamp()) or (i.state='processing' and i.lease_until<=clock_timestamp()))))
    and (c.lease_until is null or c.lease_until<=clock_timestamp()) and u.role in ('owner','manager') and u.removed_at is null and o.deleted_at is null
    and exists(select 1 from public.role_capabilities where role=u.role and capability='inventory.adjust' and granted)
    and exists(select 1 from public.source_credentials where connection_id=c.id)
   order by c.next_poll_at,c.id limit 10) q),'[]'::jsonb);
end $$;
create or replace function public.square_poll_v1(p_connection uuid,p_token uuid,p_phase text,p_error text default null) returns void
language plpgsql security definer set search_path='' as $$
declare c public.source_connections;
begin
 c:=public.source_assert_worker_v1(p_connection,p_token);
 if c.provider<>'square' or c.status<>'active' or c.consent->>'version' is distinct from 'square-consent-v1' then raise exception 'forbidden: Square source inactive' using errcode='42501'; end if;
 if p_phase='begin' then
  if c.poll_attempts>=5 or c.next_poll_at is null or c.next_poll_at>clock_timestamp() then raise exception 'conflict: Square poll not due' using errcode='23505'; end if;
  update public.source_connections set poll_attempts=poll_attempts+1,next_poll_at=clock_timestamp()+make_interval(secs=>least(3600,30*(2^(poll_attempts+1))::integer)) where id=c.id;
 elsif p_phase='finish' then
  if p_error is not null and p_error not in ('provider_unavailable','invalid_source','needs_reauth') then raise exception 'invalid: Safe poll error required' using errcode='22023'; end if;
  update public.source_connections set poll_attempts=case when p_error is null then 0 else poll_attempts end,
   next_poll_at=case when p_error='needs_reauth' or (p_error is not null and poll_attempts>=5) then null
    when p_error is not null then next_poll_at when checkpoint->>'version'='square-source-v1' then clock_timestamp()+case when checkpoint->'hasMore'='true'::jsonb then interval '1 second' else interval '15 minutes' end
    when (checkpoint->>'fromMs')::numeric>=floor(extract(epoch from clock_timestamp())*1000)-60000 then clock_timestamp()+interval '15 minutes'
    else clock_timestamp()+interval '1 second' end,
   last_error_code=case when p_error is not null and poll_attempts>=5 then 'retry_exhausted' else p_error end,
   status=case when p_error='needs_reauth' then 'needs_reauth' else status end,
   lease_token=null,lease_until=null,updated_at=clock_timestamp() where id=c.id;
 else raise exception 'invalid: Poll phase required' using errcode='22023'; end if;
end $$;

-- Native one-use proof paths now cover both supported POS providers. No worker
-- may activate a caller-selected connection by possessing the service key alone.
create or replace function public.source_credential_bind_v1(p_connection uuid,p_provider text,p_generation bigint,p_envelope jsonb) returns void
language plpgsql security definer set search_path='' as $$ begin
 raise exception 'forbidden: Native provider authorization required' using errcode='42501';
end $$;
revoke all on function public.source_credential_bind_v1(uuid,text,bigint,jsonb) from public,anon,authenticated,service_role;

create function public.square_mapping_units_v1(p_connection uuid,p_token uuid,p_catalog_ids text[]) returns jsonb
language plpgsql security definer set search_path='' as $$
declare c public.source_connections; m record; v jsonb; result jsonb:='[]';
begin
 c:=public.source_assert_worker_v1(p_connection,p_token);
 if c.provider<>'square' or c.status<>'active' or coalesce(array_length(p_catalog_ids,1),0)>500 then raise exception 'forbidden: Bounded Square mappings required' using errcode='42501'; end if;
 for m in select m.* from public.pos_product_mappings m join public.inventory_items i on i.id=m.inventory_item_id and i.organization_id=c.organization_id
  where m.connection_id=c.id and m.catalog_id=any(p_catalog_ids) and i.unit=m.to_unit and i.removed_at is null limit 501 loop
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
create function public.square_review_hint_v1(p_connection uuid,p_token uuid,p_intake uuid,p_reason text) returns void
language plpgsql security definer set search_path='' as $$
declare c public.source_connections;
begin
 c:=public.source_assert_worker_v1(p_connection,p_token);
 if c.provider<>'square' or c.status<>'active' or p_reason is null or p_reason not in ('not_completed','count_unknown','unsupported') then raise exception 'forbidden: Square source inactive' using errcode='42501'; end if;
 update public.source_intake set state='review',last_error_code='invalid_source',lease_token=null,lease_until=null,
  receipt=jsonb_build_object('version','square-review-v1','reason',p_reason)
  where id=p_intake and connection_id=c.id and organization_id=c.organization_id and state='processing'
   and lease_token=p_token and lease_until>clock_timestamp() and payload->>'version'='square-hint-v1';
 if not found then raise exception 'forbidden: Square hint unavailable' using errcode='42501'; end if;
end $$;
revoke all on function public.square_due_work_v1(),public.square_poll_v1(uuid,uuid,text,text),public.square_mapping_units_v1(uuid,uuid,text[]),public.square_review_hint_v1(uuid,uuid,uuid,text) from public,anon,authenticated,service_role;
grant execute on function public.square_due_work_v1(),public.square_poll_v1(uuid,uuid,text,text),public.square_mapping_units_v1(uuid,uuid,text[]),public.square_review_hint_v1(uuid,uuid,uuid,text) to service_role;
-- The signature verifier passes only documented IDs. Resolve tenant, consent,
-- selected locations and operator from protected storage, never event claims.
create function public.square_accept_event_v1(p_environment text,p_client_id text,p_merchant text,p_event_id text,p_created_at timestamptz,p_hints jsonb,p_revoked_at timestamptz default null) returns jsonb
language plpgsql security definer set search_path='' as $$
declare c public.source_connections; row_hint jsonb; hint jsonb; v_object text; v_id uuid; parent_id uuid; ids jsonb:='[]';
begin
 if auth.role() is distinct from 'service_role' then raise exception 'forbidden: Verified notification worker required' using errcode='42501'; end if;
 if p_environment is null or p_environment not in ('sandbox','production') or p_client_id is null
  or p_merchant is null or p_merchant!~'^[A-Za-z0-9_-]{1,192}$' or p_event_id is null or p_event_id!~'^[A-Za-z0-9_-]{1,192}$'
  or p_created_at is null or p_created_at>clock_timestamp()+interval '5 minutes'
  or jsonb_typeof(p_hints) is distinct from 'array' or jsonb_array_length(p_hints)>100 then raise exception 'invalid: Bounded Square event required' using errcode='22023'; end if;
 select * into c from public.source_connections where provider='square' and account_key=p_environment||':'||p_merchant
  and consent->>'version'='square-consent-v1' and checkpoint->>'clientId'=p_client_id and status<>'disconnected' for update;
 if not found then return jsonb_build_object('state','ignored'); end if;
 if p_revoked_at is not null then
  if p_revoked_at>clock_timestamp()+interval '5 minutes' then raise exception 'invalid: Revocation date required' using errcode='22023'; end if;
  if p_revoked_at<(c.checkpoint->>'authorizedAt')::timestamptz then return jsonb_build_object('state','ignored'); end if;
  update public.source_connections set status='needs_reauth',generation=generation+1,lease_token=null,lease_until=null,next_poll_at=null,last_error_code='needs_reauth',
   checkpoint=checkpoint||jsonb_build_object('lastRevocationAt',p_revoked_at,'lastRevocationEvent',p_event_id),updated_at=clock_timestamp() where id=c.id;
  delete from public.source_credentials where connection_id=c.id;
  return jsonb_build_object('state','revoked');
 end if;
 if c.status<>'active' or not c.own_analytics or not exists(select 1 from public.source_credentials where connection_id=c.id)
  or not exists(select 1 from public.users u join public.organizations o on o.id=u.organization_id join public.role_capabilities rc on rc.role=u.role and rc.capability='inventory.adjust' and rc.granted
   where u.id=c.operator_id and u.organization_id=c.organization_id and u.role in ('owner','manager') and u.removed_at is null and o.deleted_at is null) then return jsonb_build_object('state','ignored'); end if;
 -- Parent receipt binds the entire delivery before adding its child read hints.
 -- A replay with another object set conflicts rather than silently expanding it.
 parent_id:=public.source_accept_object_v1(c.id,jsonb_build_object('objectId','square-event:'||p_event_id,'revision','1','deliveryId','event:'||p_event_id,'effectiveAt',p_created_at,
  'payload',jsonb_build_object('version','square-event-v1','hints',p_hints)));
 for row_hint in select value from jsonb_array_elements(p_hints) loop
  hint:=row_hint->'hint';
  if jsonb_typeof(row_hint) is distinct from 'object' or row_hint-array['locationId','hint']<>'{}'::jsonb
   or jsonb_typeof(hint) is distinct from 'object' or hint->>'version' is distinct from 'square-hint-v1'
   or coalesce(hint->>'kind' not in ('order','payment','refund','count'),true)
   or coalesce(hint->>'id'!~'^[A-Za-z0-9_-]{1,192}$',true) or coalesce(row_hint->>'locationId'!~'^[A-Za-z0-9_-]{1,192}$',true)
   or hint-array['version','kind','id','locationId']<>'{}'::jsonb then raise exception 'invalid: Square read hint required' using errcode='22023'; end if;
  if not(c.consent->'locationIds' ? (row_hint->>'locationId')) then continue; end if;
  if hint->>'kind'='count' then
   if hint->>'locationId' is distinct from row_hint->>'locationId' then raise exception 'invalid: Count location changed' using errcode='22023'; end if;
   v_object:='square-count:'||encode(extensions.digest(convert_to('['||to_jsonb(hint->>'locationId')::text||','||to_jsonb(hint->>'id')::text||']','UTF8'),'sha256'),'hex');
  else
   if hint ? 'locationId' then raise exception 'invalid: Unexpected location field' using errcode='22023'; end if;
   v_object:='square-'||(hint->>'kind')||':'||(hint->>'id');
  end if;
  v_id:=public.source_accept_object_v1(c.id,jsonb_build_object('objectId',v_object,'revision',p_event_id,'deliveryId','hint:'||p_event_id||':'||encode(extensions.digest(convert_to(v_object,'UTF8'),'sha256'),'hex'),
   'effectiveAt',null,'payload',hint));
  ids:=ids||jsonb_build_array(v_id);
 end loop;
 update public.source_intake set state='complete',completed_at=clock_timestamp(),receipt=jsonb_build_object('version','square-event-accepted-v1','intakeIds',ids) where id=parent_id;
 return jsonb_build_object('state','accepted','accepted',jsonb_array_length(ids));
end $$;
revoke all on function public.square_accept_event_v1(text,text,text,text,timestamptz,jsonb,timestamptz) from public,anon,authenticated,service_role;
grant execute on function public.square_accept_event_v1(text,text,text,text,timestamptz,jsonb,timestamptz) to service_role;
commit;
