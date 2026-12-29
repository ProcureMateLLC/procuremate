-- 20260710190000_scan_uploads.sql
-- Records every image a user uploads/captures for a shelf scan (the org-uploads
-- bucket archive, resource scans/) as a first-class, queryable row instead of a
-- bucket orphan. Pairs with /api/inventory/scan-upload.
--
-- Writes go ONLY through record_scan_upload, which forces org/user from the
-- session (SECURITY DEFINER tenant-guard pattern — mirrors register_device_token)
-- and rejects a storage_key outside the caller's own {org}/{user}/ prefix, the
-- same boundary the org-uploads storage RLS enforces. Reads are org-scoped RLS.
-- Additive + idempotent (safe to re-run). Applied to prod via MCP.

create table if not exists public.scan_uploads (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  uploaded_by uuid references auth.users(id) on delete set null,
  storage_bucket text not null default 'org-uploads',
  storage_key text not null,
  source text,
  mime text,
  byte_size integer,
  created_at timestamptz not null default now(),
  constraint scan_uploads_bucket_key_key unique (storage_bucket, storage_key)
);

alter table public.scan_uploads enable row level security;

-- READ: any member of the owning org may list the org's scan uploads.
drop policy if exists scan_uploads_select_own_org on public.scan_uploads;
create policy scan_uploads_select_own_org on public.scan_uploads
  for select using (organization_id = public.current_organization_id());

create index if not exists scan_uploads_org_created_idx
  on public.scan_uploads (organization_id, created_at desc);
create index if not exists scan_uploads_uploaded_by_idx
  on public.scan_uploads (uploaded_by);

-- Sole write path: forces org/user from the session and verifies the key sits
-- under the caller's own prefix. The on-conflict upsert only dedupes a literal
-- same-key re-insert; keys are random-UUID per call (orgUploadKey), so this is a
-- belt-and-braces guard, not the primary idempotency mechanism.
create or replace function public.record_scan_upload(
  p_storage_key text,
  p_source text default null,
  p_mime text default null,
  p_byte_size integer default null
) returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org uuid := public.current_organization_id();
  v_user uuid := auth.uid();
  v_key text := trim(coalesce(p_storage_key, ''));
  v_id uuid;
begin
  if v_org is null or v_user is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;
  if v_key = '' then
    raise exception 'storage_key required';
  end if;
  -- Defense-in-depth: the key MUST live under this org+user's prefix.
  if split_part(v_key, '/', 1) <> v_org::text
     or split_part(v_key, '/', 2) <> v_user::text then
    raise exception 'forbidden: storage_key outside caller prefix';
  end if;

  insert into public.scan_uploads
    (organization_id, uploaded_by, storage_key, source, mime, byte_size)
  values (v_org, v_user, v_key, p_source, p_mime, p_byte_size)
  on conflict (storage_bucket, storage_key) do update
    set source = coalesce(excluded.source, public.scan_uploads.source)
  returning id into v_id;

  return v_id;
end;
$$;

revoke all on function public.record_scan_upload(text, text, text, integer) from public, anon;
grant execute on function public.record_scan_upload(text, text, text, integer) to authenticated;
