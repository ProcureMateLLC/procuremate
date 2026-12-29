-- 20260709124500_org_uploads_bucket_rls.sql
-- PM-322: private per-org/per-user image bucket with tenant-isolation RLS.
--
-- Object key convention: {org_id}/{user_id}/{resource}/{uuid}.{ext}
--   foldername(name)[1] = org_id   (tenant boundary)
--   foldername(name)[2] = user_id  (owner)
-- The server ALWAYS derives the org/user prefix from the authenticated session
-- (lib/storage/org-uploads.ts); these policies are defense-in-depth so a
-- client-supplied path can't escalate. Deny-by-default holds for anything not
-- matched below (RLS is enabled on storage.objects).
--
-- Verified live (2026-07-09) by impersonating a user from Org A: own-org read +
-- own write allowed; cross-org read, same-org other-user write, and cross-org
-- write all denied.
--
-- Applied to prod 2026-07-09 via MCP (name: org_uploads_bucket_rls).

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'org-uploads',
  'org-uploads',
  false,
  8388608, -- 8 MB
  array['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']
)
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- READ: any member of the owning org may read the org's images (segment 1 = their org).
drop policy if exists "org_uploads_read" on storage.objects;
create policy "org_uploads_read" on storage.objects
  for select to authenticated
  using (
    bucket_id = 'org-uploads'
    and (storage.foldername(name))[1] = public.current_organization_id()::text
  );

-- WRITE: a user may upload ONLY under their own org AND their own user prefix.
drop policy if exists "org_uploads_insert" on storage.objects;
create policy "org_uploads_insert" on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'org-uploads'
    and (storage.foldername(name))[1] = public.current_organization_id()::text
    and (storage.foldername(name))[2] = auth.uid()::text
  );

-- UPDATE: the owning user only, staying within their own org/user prefix.
drop policy if exists "org_uploads_update" on storage.objects;
create policy "org_uploads_update" on storage.objects
  for update to authenticated
  using (
    bucket_id = 'org-uploads'
    and (storage.foldername(name))[1] = public.current_organization_id()::text
    and (storage.foldername(name))[2] = auth.uid()::text
  )
  with check (
    bucket_id = 'org-uploads'
    and (storage.foldername(name))[1] = public.current_organization_id()::text
    and (storage.foldername(name))[2] = auth.uid()::text
  );

-- DELETE: the owning user only.
drop policy if exists "org_uploads_delete" on storage.objects;
create policy "org_uploads_delete" on storage.objects
  for delete to authenticated
  using (
    bucket_id = 'org-uploads'
    and (storage.foldername(name))[1] = public.current_organization_id()::text
    and (storage.foldername(name))[2] = auth.uid()::text
  );
