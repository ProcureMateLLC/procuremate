-- =============================================================================
-- Chat persistence: AI assistant threads + messages, scoped per-org.
-- Backing for /api/chat/threads + /ai page in apps/web.
-- =============================================================================

create table public.chat_threads (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  created_by uuid not null references public.users(id) on delete cascade,
  title text not null default 'New conversation',
  pinned boolean not null default false,
  archived boolean not null default false,
  last_message_preview text,
  last_message_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index chat_threads_org_idx
  on public.chat_threads(organization_id, last_message_at desc nulls last, created_at desc);
create index chat_threads_user_idx
  on public.chat_threads(created_by, last_message_at desc nulls last);

create table public.chat_messages (
  id uuid primary key default gen_random_uuid(),
  thread_id uuid not null references public.chat_threads(id) on delete cascade,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  role text not null check (role in ('user', 'assistant', 'system')),
  content text not null,
  payload jsonb,
  created_at timestamptz not null default now()
);

create index chat_messages_thread_idx
  on public.chat_messages(thread_id, created_at asc);
create index chat_messages_org_idx
  on public.chat_messages(organization_id, created_at desc);

alter table public.chat_threads enable row level security;
alter table public.chat_messages enable row level security;

create policy "chat_threads_select" on public.chat_threads
  for select to authenticated
  using (organization_id = current_organization_id());

create policy "chat_threads_insert" on public.chat_threads
  for insert to authenticated
  with check (
    organization_id = current_organization_id()
    and created_by = auth.uid()
  );

create policy "chat_threads_update" on public.chat_threads
  for update to authenticated
  using (organization_id = current_organization_id())
  with check (organization_id = current_organization_id());

create policy "chat_threads_delete" on public.chat_threads
  for delete to authenticated
  using (organization_id = current_organization_id());

create policy "chat_messages_select" on public.chat_messages
  for select to authenticated
  using (organization_id = current_organization_id());

create policy "chat_messages_insert" on public.chat_messages
  for insert to authenticated
  with check (organization_id = current_organization_id());

create policy "chat_messages_delete" on public.chat_messages
  for delete to authenticated
  using (organization_id = current_organization_id());

create or replace function public.touch_chat_thread()
returns trigger
language plpgsql
security invoker
set search_path = public
as $$
begin
  update public.chat_threads
     set updated_at        = now(),
         last_message_at   = new.created_at,
         last_message_preview = substr(coalesce(new.content, ''), 1, 200)
   where id = new.thread_id;
  return new;
end;
$$;

create trigger chat_messages_touch_thread
  after insert on public.chat_messages
  for each row execute function public.touch_chat_thread();
