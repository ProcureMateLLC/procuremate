-- Remove the unused Amazon Business token placeholder and per-line status.
-- Guard against data loss under the same locks as the DROP: abort if either
-- field ever acquired meaningful data. No CASCADE and no order history deletion.
begin;
set local lock_timeout = '5s';
lock table public.retailer_connections, public.retailer_order_lines in access exclusive mode;
do $$ begin
  if exists (select 1 from public.retailer_connections where credentials_cipher is not null or provider <> 'zinc')
     or exists (select 1 from public.retailer_order_lines where status <> 'pending') then
    raise exception 'Restock cleanup requires review: legacy storage contains data';
  end if;
end $$;
drop function public.retailer_connection_upsert(text, text, text, text);
alter table public.retailer_connections drop column credentials_cipher;
alter table public.retailer_connections drop constraint retailer_connections_provider_check;
alter table public.retailer_connections add constraint retailer_connections_provider_check check (provider = 'zinc');
alter table public.retailer_order_lines drop column status;

create function public.retailer_connection_upsert(p_provider text, p_retailer text, p_external_ref text)
returns uuid language plpgsql security definer set search_path = public as $$
declare v_org uuid := current_organization_id(); v_id uuid;
begin
  if v_org is null or not coalesce(role_has_capability(auth.uid(), 'recommendation.lifecycle'), false) then
    raise exception 'forbidden: capability' using errcode = '42501';
  end if;
  if p_provider is distinct from 'zinc' then raise exception 'invalid: unknown provider'; end if;
  insert into retailer_connections (organization_id, provider, retailer, external_ref, status, last_verified_at, connected_by)
    values (v_org, p_provider, p_retailer, p_external_ref, 'active', now(), auth.uid())
    on conflict (organization_id, provider, retailer) do update
      set external_ref = excluded.external_ref, status = 'active', last_verified_at = now(), connected_by = auth.uid()
    returning id into v_id;
  return v_id;
end;
$$;
revoke all on function public.retailer_connection_upsert(text, text, text) from public, anon;
grant execute on function public.retailer_connection_upsert(text, text, text) to authenticated;
-- Purchase state is now committed by retailer_order_sync_purchase; the old
-- session-only call could never run from the service-role placement route.
drop function public.rec_lifecycle_mark_ordered(uuid, integer);

commit;
