-- PM-663 / PM-680. Native Gmail pages enter the canonical durable inbox.
-- This creates no mailbox grant, extraction call, purchase, payment or stock effect.
begin;
set local lock_timeout='3s';
alter table public.source_connections
  add column next_poll_at timestamptz default clock_timestamp(),
  add column poll_attempts integer not null default 0 check (poll_attempts between 0 and 5);
create index source_connection_poll_due on public.source_connections(next_poll_at,id)
  where provider='gmail' and status='active';
create function public.gmail_poll_rearm_v1() returns trigger
language plpgsql set search_path='' as $$
begin
  if new.provider='gmail' and new.status='active' and old.status is distinct from new.status then
    new.next_poll_at:=clock_timestamp(); new.poll_attempts:=0;
  end if;
  return new;
end $$;
revoke all on function public.gmail_poll_rearm_v1() from public,anon,authenticated,service_role;
create trigger gmail_poll_rearm before update on public.source_connections
  for each row execute function public.gmail_poll_rearm_v1();

create function public.gmail_due_sources_v1() returns jsonb
language plpgsql security definer set search_path='' as $$
begin
  if auth.role() is distinct from 'service_role' then raise exception 'forbidden: Source worker required' using errcode='42501'; end if;
  return coalesce((select jsonb_agg(q.id order by q.next_poll_at,q.id) from
    (select c.id,c.next_poll_at from public.source_connections c
      join public.users u on u.id=c.operator_id and u.organization_id=c.organization_id
      join public.organizations o on o.id=c.organization_id
      where c.provider='gmail' and c.status='active' and c.own_analytics and c.consent->>'version'='gmail-consent-v1'
        and c.next_poll_at<=clock_timestamp() and c.poll_attempts<5 and (c.lease_until is null or c.lease_until<=clock_timestamp())
        and u.role in ('owner','manager') and u.removed_at is null and o.deleted_at is null
        and exists(select 1 from public.role_capabilities where role=u.role and capability='invoice.confirm' and granted)
        and exists(select 1 from public.source_credentials where connection_id=c.id)
      order by c.next_poll_at,c.id limit 10) q),'[]'::jsonb);
end $$;
revoke all on function public.gmail_due_sources_v1() from public,anon,authenticated,service_role;
grant execute on function public.gmail_due_sources_v1() to service_role;

create function public.gmail_accept_page_v1(p_connection uuid,p_token uuid,p_version bigint,p_expected jsonb,p_next jsonb,p_messages jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare c public.source_connections; m jsonb; v_revision text; v_id uuid; v_count integer:=0;
begin
  c:=public.source_assert_worker_v1(p_connection,p_token);
  if c.provider<>'gmail' or c.status<>'active' or c.checkpoint->>'version' is distinct from 'gmail-source-v1'
    or c.consent->>'version' is distinct from 'gmail-consent-v1' then
    raise exception 'forbidden: Native mailbox authorization required' using errcode='42501';
  end if;
  if c.checkpoint_version is distinct from p_version or (c.checkpoint->'sync') is distinct from coalesce(p_expected,'null'::jsonb) then
    raise exception 'conflict: Mailbox checkpoint changed' using errcode='23505';
  end if;
  if jsonb_typeof(p_next) is distinct from 'object' or p_next->>'version' is distinct from 'gmail-sync-v1'
    or p_next-array['version','scope','phase','start','end','historyId','page','seenPages','gaps']<>'{}'::jsonb
    or coalesce(p_next->>'phase' not in ('backfill','history','idle'),true)
    or coalesce(p_next->>'historyId' !~ '^[0-9]{1,40}$',true)
    or coalesce(p_next->>'scope' !~ '^[a-f0-9]{64}$',true)
    or coalesce(p_next->>'start' !~ '^[0-9]{1,16}$',true) or coalesce(p_next->>'end' !~ '^[0-9]{1,16}$',true)
    or (p_next->>'start')::numeric>(p_next->>'end')::numeric
    or jsonb_typeof(p_next->'gaps') is distinct from 'array' or jsonb_array_length(p_next->'gaps')>2
    or exists(select 1 from jsonb_array_elements_text(p_next->'gaps') g where g not in ('history_expired','window_limited'))
    or jsonb_typeof(p_next->'seenPages') is distinct from 'array' or jsonb_array_length(p_next->'seenPages')>10000
    or exists(select 1 from jsonb_array_elements_text(p_next->'seenPages') h where h!~'^[a-f0-9]{64}$')
    or (p_next->'page' is distinct from 'null'::jsonb and (jsonb_typeof(p_next->'page') is distinct from 'string' or length(p_next->>'page') not between 1 and 4096))
    or octet_length(p_next::text)>1048576
    or (c.checkpoint->'sync'<>'null'::jsonb and c.checkpoint#>>'{sync,scope}' is distinct from p_next->>'scope')
    or jsonb_typeof(p_messages) is distinct from 'array' or jsonb_array_length(p_messages)>10000 or octet_length(p_messages::text)>5242880
    or ((c.checkpoint->'sync')='null'::jsonb and jsonb_array_length(p_messages)<>0) then
    raise exception 'invalid: Native mailbox page required' using errcode='22023';
  end if;
  for m in select value from jsonb_array_elements(p_messages) loop
    if jsonb_typeof(m) is distinct from 'object' or m-array['id','change','revision','candidateSource']<>'{}'::jsonb
      or coalesce(m->>'id' !~ '^[A-Za-z0-9_-]{1,256}$',true)
      or coalesce(m->>'change' not in ('inspect','deleted'),true)
      or coalesce(m->>'candidateSource' not in ('procurement_search','history'),true)
      or (m->'revision' is distinct from 'null'::jsonb and coalesce(m->>'revision' !~ '^[0-9]{1,40}$',true))
      or ((m->>'candidateSource'='procurement_search') is distinct from (m->'revision'='null'::jsonb)) then
      raise exception 'invalid: Native mailbox hint required' using errcode='22023';
    end if;
    v_revision:=coalesce(m->>'revision','search-v1')||':'||(m->>'change');
    v_id:=public.source_accept_object_v1(c.id,jsonb_build_object(
      'objectId',m->>'id','revision',v_revision,
      'deliveryId',encode(extensions.digest(convert_to((m->>'id')||':'||v_revision,'UTF8'),'sha256'),'hex'),
      'effectiveAt',null,'payload',jsonb_build_object('version','gmail-message-hint-v1','messageId',m->>'id',
        'change',m->>'change','candidateSource',m->>'candidateSource')));
    v_count:=v_count+1;
  end loop;
  update public.source_connections set checkpoint=jsonb_set(checkpoint,'{sync}',p_next),checkpoint_version=checkpoint_version+1,
    last_success_at=clock_timestamp(),last_error_code=null,updated_at=clock_timestamp() where id=c.id;
  return jsonb_build_object('checkpointVersion',c.checkpoint_version+1,'accepted',v_count);
end $$;
revoke all on function public.gmail_accept_page_v1(uuid,uuid,bigint,jsonb,jsonb,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.gmail_accept_page_v1(uuid,uuid,bigint,jsonb,jsonb,jsonb) to service_role;

create function public.gmail_finish_poll_v1(p_connection uuid,p_token uuid,p_error text default null) returns void
language plpgsql security definer set search_path='' as $$
declare c public.source_connections; v_attempt integer;
begin
  c:=public.source_assert_worker_v1(p_connection,p_token);
  if c.provider<>'gmail' or c.status<>'active' then raise exception 'forbidden: Native mailbox inactive' using errcode='42501'; end if;
  if p_error is not null and p_error not in ('provider_unavailable','invalid_source','needs_reauth') then
    raise exception 'invalid: Safe poll failure required' using errcode='22023';
  end if;
  v_attempt:=case when p_error is null then 0 else least(5,c.poll_attempts+1) end;
  update public.source_connections set poll_attempts=v_attempt,lease_token=null,lease_until=null,
    last_error_code=case when v_attempt=5 then 'retry_exhausted' else p_error end,
    status=case when p_error='needs_reauth' then 'needs_reauth' else status end,
    next_poll_at=case when v_attempt=5 or p_error='needs_reauth' then null
      when p_error is not null then clock_timestamp()+make_interval(secs=>least(3600,30*(2^v_attempt)::integer))
      when checkpoint#>>'{sync,phase}'='idle' then clock_timestamp()+interval '15 minutes'
      else clock_timestamp()+interval '1 second' end,updated_at=clock_timestamp() where id=c.id;
end $$;
revoke all on function public.gmail_finish_poll_v1(uuid,uuid,text) from public,anon,authenticated,service_role;
grant execute on function public.gmail_finish_poll_v1(uuid,uuid,text) to service_role;

create function public.gmail_request_poll_v1(p_connection uuid) returns void
language plpgsql security definer set search_path='' as $$
declare c public.source_connections;
begin
  c:=public.source_assert_operator_v1(p_connection);
  if c.provider<>'gmail' or c.status<>'active' or not c.own_analytics then
    raise exception 'conflict: Reconnect or resume the mailbox first' using errcode='23505';
  end if;
  update public.source_connections set next_poll_at=clock_timestamp(),poll_attempts=0 where id=c.id;
end $$;
revoke all on function public.gmail_request_poll_v1(uuid) from public,anon,authenticated,service_role;
grant execute on function public.gmail_request_poll_v1(uuid) to authenticated;

create function public.gmail_sync_progress_v1(p_connection uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare c public.source_connections;
begin
  c:=public.source_assert_operator_v1(p_connection);
  if c.provider<>'gmail' then raise exception 'forbidden: Mailbox unavailable' using errcode='42501'; end if;
  return jsonb_build_object('connectionId',c.id,'phase',coalesce(c.checkpoint#>>'{sync,phase}','not_started'),
    'coverageGaps',coalesce(c.checkpoint#>'{sync,gaps}','[]'::jsonb),'lastSuccessAt',c.last_success_at,
    'nextPollAt',c.next_poll_at,'attempts',c.poll_attempts,'error',c.last_error_code,
    'pending',(select count(*) from public.source_intake where connection_id=c.id and state in ('pending','processing')),
    'review',(select count(*) from public.source_intake where connection_id=c.id and state='review'),
    'failed',(select count(*) from public.source_intake where connection_id=c.id and state='failed'));
end $$;
revoke all on function public.gmail_sync_progress_v1(uuid) from public,anon,authenticated,service_role;
grant execute on function public.gmail_sync_progress_v1(uuid) to authenticated;
commit;
