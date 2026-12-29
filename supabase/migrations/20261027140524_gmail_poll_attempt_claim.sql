-- Count an attempted poll before provider access, including process crashes.
begin;
set local lock_timeout='3s';
create function public.gmail_begin_poll_v1(p_connection uuid,p_token uuid) returns void
language plpgsql security definer set search_path='' as $$
declare c public.source_connections;
begin
  c:=public.source_assert_worker_v1(p_connection,p_token);
  if c.provider<>'gmail' or c.status<>'active' then raise exception 'forbidden: Native mailbox inactive' using errcode='42501'; end if;
  if c.poll_attempts>=5 then raise exception 'conflict: Mailbox retry limit reached' using errcode='23505'; end if;
  update public.source_connections set poll_attempts=poll_attempts+1,
    next_poll_at=clock_timestamp()+make_interval(secs=>least(3600,30*(2^(poll_attempts+1))::integer)),updated_at=clock_timestamp()
    where id=c.id;
end $$;
revoke all on function public.gmail_begin_poll_v1(uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function public.gmail_begin_poll_v1(uuid,uuid) to service_role;

create or replace function public.gmail_finish_poll_v1(p_connection uuid,p_token uuid,p_error text default null) returns void
language plpgsql security definer set search_path='' as $$
declare c public.source_connections; v_attempt integer;
begin
  c:=public.source_assert_worker_v1(p_connection,p_token);
  if c.provider<>'gmail' or c.status<>'active' then raise exception 'forbidden: Native mailbox inactive' using errcode='42501'; end if;
  if p_error is not null and p_error not in ('provider_unavailable','invalid_source','needs_reauth') then
    raise exception 'invalid: Safe poll failure required' using errcode='22023';
  end if;
  v_attempt:=case when p_error is null then 0 else c.poll_attempts end;
  update public.source_connections set poll_attempts=v_attempt,lease_token=null,lease_until=null,
    last_error_code=case when v_attempt>=5 then 'retry_exhausted' else p_error end,
    status=case when p_error='needs_reauth' then 'needs_reauth' else status end,
    next_poll_at=case when v_attempt>=5 or p_error='needs_reauth' then null
      when p_error is not null then clock_timestamp()+make_interval(secs=>least(3600,30*(2^v_attempt)::integer))
      when checkpoint#>>'{sync,phase}'='idle' then clock_timestamp()+interval '15 minutes'
      else clock_timestamp()+interval '1 second' end,updated_at=clock_timestamp() where id=c.id;
end $$;

create or replace function public.gmail_sync_progress_v1(p_connection uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare c public.source_connections;
begin
  c:=public.source_assert_operator_v1(p_connection);
  if c.provider<>'gmail' then raise exception 'forbidden: Mailbox unavailable' using errcode='42501'; end if;
  return jsonb_build_object('connectionId',c.id,'phase',coalesce(c.checkpoint#>>'{sync,phase}','not_started'),
    'coverageGaps',coalesce(c.checkpoint#>'{sync,gaps}','[]'::jsonb),'lastSuccessAt',c.last_success_at,
    'nextPollAt',case when c.poll_attempts>=5 then null else c.next_poll_at end,'attempts',c.poll_attempts,
    'error',case when c.poll_attempts>=5 and (c.lease_until is null or c.lease_until<=clock_timestamp()) then 'retry_exhausted' else c.last_error_code end,
    'pending',(select count(*) from public.source_intake where connection_id=c.id and state in ('pending','processing')),
    'review',(select count(*) from public.source_intake where connection_id=c.id and state='review'),
    'failed',(select count(*) from public.source_intake where connection_id=c.id and state='failed'));
end $$;
commit;
