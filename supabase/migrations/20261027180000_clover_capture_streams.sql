-- PM670: preserve bounded poll recovery while advancing all native Clover read streams.
begin;
create or replace function public.clover_poll_v1(p_connection uuid,p_token uuid,p_phase text,p_error text default null) returns void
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
    when p_error is not null then next_poll_at when checkpoint->>'version'='clover-source-v2' then clock_timestamp()+case when checkpoint->'hasMore'='true'::jsonb then interval '1 second' else interval '15 minutes' end
    when (checkpoint->>'fromMs')::numeric>=floor(extract(epoch from clock_timestamp())*1000)-60000 then clock_timestamp()+interval '15 minutes'
    else clock_timestamp()+interval '1 second' end,
   last_error_code=case when p_error is not null and poll_attempts>=5 then 'retry_exhausted' else p_error end,
   status=case when p_error='needs_reauth' then 'needs_reauth' else status end,
   lease_token=null,lease_until=null,updated_at=clock_timestamp() where id=c.id;
 else raise exception 'invalid: Poll phase required' using errcode='22023'; end if;
end $$;
commit;
