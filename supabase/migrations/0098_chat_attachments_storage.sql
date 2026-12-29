-- 0098_chat_attachments_storage.sql
-- Private bucket for files attached to Mate chat as context. Files live until
-- an action copies them elsewhere (e.g. into the invoices bucket on Create
-- Invoice). Path convention: org/{organization_id}/{uuid}-{filename}.

insert into storage.buckets (id, name, public)
values ('chat-attachments', 'chat-attachments', false)
on conflict (id) do nothing;

-- Org members may read/write only within their org's folder. foldername(name)[2]
-- is the {organization_id} segment for path org/{organization_id}/...
drop policy if exists "chat_attachments_rw" on storage.objects;
create policy "chat_attachments_rw" on storage.objects
  for all to authenticated
  using (
    bucket_id = 'chat-attachments'
    and (storage.foldername(name))[1] = 'org'
    and (storage.foldername(name))[2] = current_organization_id()::text
  )
  with check (
    bucket_id = 'chat-attachments'
    and (storage.foldername(name))[1] = 'org'
    and (storage.foldername(name))[2] = current_organization_id()::text
  );
