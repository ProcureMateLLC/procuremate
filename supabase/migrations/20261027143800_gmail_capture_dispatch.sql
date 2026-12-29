-- PM-663: polling retry exhaustion stays authoritative. Already accepted work
-- can recover independently without reissuing a failed list request.
begin;
create or replace function public.gmail_due_sources_v1() returns jsonb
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
create function public.gmail_due_work_v1() returns jsonb
language plpgsql security definer set search_path='' as $$
begin
 if auth.role() is distinct from 'service_role' then raise exception 'forbidden: Source worker required' using errcode='42501'; end if;
 return coalesce((select jsonb_agg(q.id order by q.next_poll_at,q.id) from
  (select c.id,c.next_poll_at from public.source_connections c join public.users u on u.id=c.operator_id and u.organization_id=c.organization_id
   join public.organizations o on o.id=c.organization_id
   where c.provider='gmail' and c.status='active' and c.own_analytics and c.consent->>'version'='gmail-consent-v1'
    and ((c.next_poll_at<=clock_timestamp() and c.poll_attempts<5) or exists(select 1 from public.source_intake i where i.connection_id=c.id and i.attempts<5
     and ((i.state='pending' and i.retry_at<=clock_timestamp()) or (i.state='processing' and i.lease_until<=clock_timestamp()))))
    and (c.lease_until is null or c.lease_until<=clock_timestamp()) and u.role in ('owner','manager') and u.removed_at is null and o.deleted_at is null
    and exists(select 1 from public.role_capabilities where role=u.role and capability='invoice.confirm' and granted)
    and exists(select 1 from public.source_credentials where connection_id=c.id)
   order by c.next_poll_at,c.id limit 10) q),'[]'::jsonb);
end $$;
revoke all on function public.gmail_due_work_v1() from public,anon,authenticated,service_role;
grant execute on function public.gmail_due_work_v1() to service_role;
commit;
