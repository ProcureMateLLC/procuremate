-- PM-663 A3: expose existing capture schedule separately from connection status.
-- v1/v2 retain their exact wire and authorization. No scheduler or rights change.
begin;
set local lock_timeout='10s';

create function public.source_health_v3() returns jsonb
language sql security definer set search_path='' as $$
 select coalesce(jsonb_agg(h.value||jsonb_build_object('poll',case when c.provider='file' then null
  else jsonb_build_object('version','source-health-poll-v1','sampledAt',statement_timestamp(),
   'nextAttemptAt',c.next_poll_at,'leaseUntil',c.lease_until,
   -- Native provider writers already stop at five attempts. An in-flight last
   -- attempt is not exhausted until its actual lease expires.
   'retryStopped',c.poll_attempts>=5 and (c.lease_until is null or c.lease_until<=statement_timestamp())) end)
  order by h.ordinal),'[]'::jsonb)
 from jsonb_array_elements(public.source_health_v2()) with ordinality as h(value,ordinal)
 join public.source_connections c on c.id=(h.value->>'id')::uuid
  and c.organization_id=public.current_organization_id()
$$;
revoke all on function public.source_health_v3() from public,anon,authenticated,service_role;
grant execute on function public.source_health_v3() to authenticated;
notify pgrst, 'reload schema';
commit;
