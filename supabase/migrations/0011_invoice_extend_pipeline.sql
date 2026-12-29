-- =============================================================================
-- Invoice OCR pipeline (Extend AI).
--
-- Replaces the inline Claude vision flow on invoices with an async pipeline
-- backed by Extend's Workflow Runs API. We need:
--   1. A column to remember which Extend workflow run produced the parsed_lines
--      (so we can poll status, surface review URLs, and avoid re-running).
--   2. A column to remember when extraction completed (drives the "stale"
--      indicator when an Extend run is stuck > 5 min).
--   3. A column for the error message when ocr_status='failed' so the user
--      sees something more useful than "Failed".
--   4. A private storage bucket for the source files (PDFs/images), org-scoped
--      via the same `org/<org_id>/...` prefix convention as `snapshots`.
--      Extend pulls from short-lived signed URLs, never directly from this
--      bucket — public exposure is not required.
-- =============================================================================

alter table invoices
  add column if not exists extend_workflow_run_id text,
  add column if not exists extracted_at timestamptz,
  add column if not exists error_message text;

create index if not exists invoices_extend_run_idx
  on invoices (extend_workflow_run_id)
  where extend_workflow_run_id is not null;

-- ----- storage bucket for invoice source files ---------------------------

insert into storage.buckets (id, name, public)
values ('invoices', 'invoices', false)
on conflict (id) do nothing;

create policy "invoices_select"
  on storage.objects for select to authenticated
  using (
    bucket_id = 'invoices'
    and (storage.foldername(name))[1] = 'org'
    and (storage.foldername(name))[2] = current_organization_id()::text
  );
create policy "invoices_insert"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'invoices'
    and (storage.foldername(name))[1] = 'org'
    and (storage.foldername(name))[2] = current_organization_id()::text
  );
create policy "invoices_delete"
  on storage.objects for delete to authenticated
  using (
    bucket_id = 'invoices'
    and (storage.foldername(name))[1] = 'org'
    and (storage.foldername(name))[2] = current_organization_id()::text
  );
