-- 20260723140000_upload_persistence_guest_and_prune.sql
-- Two additive, service-role-only helpers so EVERY uploaded picture/file is
-- persisted and the retention cron can actually run. Additive + idempotent
-- (CREATE OR REPLACE / IF NOT EXISTS), no destructive DDL. Applied to prod via MCP.
--
-- 1) record_guest_scan_upload — the guest twin of record_scan_upload. A room-QR
--    guest has no auth.uid(), so record_scan_upload (which hard-requires it and
--    forces a {org}/{uid}/ key) can never index a guest archive. This writer
--    takes the org explicitly, permits a NULL uploaded_by (the column already
--    allows it), and only requires the key to live under the org prefix. Guest
--    objects land under {org}/guest/scans/... via the service-role storage seam
--    (org-uploads INSERT RLS needs foldername[2]=auth.uid(), so a guest write
--    must bypass RLS); admins still read them back because org_uploads_read is
--    org-scoped only. Service-role only.
--
-- 2) list_expired_storage_objects — the prune-archived-images cron listed
--    storage.objects through PostgREST (.schema('storage')), but the storage
--    schema is not exposed to the data API, so every run failed ("list failed").
--    This SECURITY DEFINER function lives in the exposed public schema and reads
--    storage.objects directly, returning expired keys for the cron to remove.
--    Service-role only.

-- 1) Guest scan-upload indexer -------------------------------------------------
create or replace function public.record_guest_scan_upload(
  p_org uuid,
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
  v_key text := trim(coalesce(p_storage_key, ''));
  v_id uuid;
begin
  -- Trusted server seam only: EXECUTE is granted solely to service_role (see the
  -- REVOKE/GRANT below), which is the access guard — a guest supplies the org
  -- explicitly because there is no session user to derive it from.
  if p_org is null then
    raise exception 'org required';
  end if;
  if v_key = '' then
    raise exception 'storage_key required';
  end if;
  -- Defense-in-depth: the key MUST live under the supplied org's prefix.
  if split_part(v_key, '/', 1) <> p_org::text then
    raise exception 'forbidden: storage_key outside org prefix';
  end if;

  insert into public.scan_uploads
    (organization_id, uploaded_by, storage_key, source, mime, byte_size)
  values (p_org, null, v_key, p_source, p_mime, p_byte_size)
  on conflict (storage_bucket, storage_key) do update
    set source = coalesce(excluded.source, public.scan_uploads.source)
  returning id into v_id;

  return v_id;
end;
$$;

revoke all on function public.record_guest_scan_upload(uuid, text, text, text, integer)
  from public, anon, authenticated;
grant execute on function public.record_guest_scan_upload(uuid, text, text, text, integer)
  to service_role;

-- 2) Expired-object lister for the retention cron -----------------------------
create or replace function public.list_expired_storage_objects(
  p_bucket text,
  p_cutoff timestamptz,
  p_limit integer default 5000
) returns setof text
language sql
security definer
set search_path = storage, public
as $$
  select name
  from storage.objects
  where bucket_id = p_bucket
    and created_at < p_cutoff
  order by created_at asc
  limit greatest(coalesce(p_limit, 0), 0);
$$;

revoke all on function public.list_expired_storage_objects(text, timestamptz, integer)
  from public, anon, authenticated;
grant execute on function public.list_expired_storage_objects(text, timestamptz, integer)
  to service_role;
