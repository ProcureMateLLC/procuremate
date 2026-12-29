-- Stage 1: additive prerequisites for the security application release.
-- Compatible with the previous web build. Deploy and verify the updated server
-- before merging the separate enforcement migration; do not merge both PRs at once.
begin;
set local lock_timeout = '5s';

create or replace function public.retailer_connection_upsert_for_org(
  p_organization_id uuid,
  p_connected_by uuid,
  p_provider text,
  p_retailer text,
  p_external_ref text
) returns uuid language plpgsql security definer set search_path = public as $$
declare v_id uuid;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'forbidden: service role only' using errcode = '42501';
  end if;
  if not exists (
    select 1 from public.users u join public.organizations o on o.id = u.organization_id
    where u.id = p_connected_by and u.organization_id = p_organization_id
      and u.removed_at is null and o.deleted_at is null and u.role in ('owner', 'manager')
  ) then
    raise exception 'forbidden: owner or manager required' using errcode = '42501';
  end if;
  if p_provider is distinct from 'zinc' or nullif(btrim(p_retailer), '') is null
    or nullif(btrim(p_external_ref), '') is null then
    raise exception 'invalid: provider, retailer and account required';
  end if;
  -- Serialize claims of the same opaque provider handle across organizations.
  perform pg_advisory_xact_lock(hashtextextended(p_provider || ':' || p_external_ref, 0));
  if exists (select 1 from public.retailer_connections
    where provider = p_provider and external_ref = p_external_ref
      and organization_id <> p_organization_id) then
    raise exception 'forbidden: account already belongs to another organization' using errcode = '42501';
  end if;
  insert into public.retailer_connections
    (organization_id, provider, retailer, external_ref, status, last_verified_at, connected_by)
  values (p_organization_id, p_provider, p_retailer, p_external_ref, 'active', now(), p_connected_by)
  on conflict (organization_id, provider, retailer) do update
    set external_ref = excluded.external_ref, status = 'active',
      last_verified_at = now(), connected_by = excluded.connected_by
  returning id into v_id;
  return v_id;
end $$;
revoke all on function public.retailer_connection_upsert_for_org(uuid, uuid, text, text, text) from public, anon, authenticated;
grant execute on function public.retailer_connection_upsert_for_org(uuid, uuid, text, text, text) to service_role;

alter table public.item_identifiers add column is_curated boolean not null default false;
comment on column public.item_identifiers.is_curated is
  'Only trusted server curation may expose a global identifier; tenant scans remain organization-scoped.';

commit;
