-- Argus persistent memory (PM-168): durable, user-stated standing notes that
-- survive across chat threads ("always put snack deliveries in Pantry").
-- Strictly per-user for now — a memory is one user's preference, never shared
-- across the org — and soft-deleted so "forget" is reversible server-side.
--
-- Live workspace context (rooms, recent items) is deliberately NOT stored here:
-- the chat grounds those through read tools, and duplicating them into a memory
-- store would let stale copies drift from the database.
--
-- Writes go through the user's own RLS-scoped client (no RPC needed — every
-- policy pins both the org and the caller's own user id). Additive + idempotent.
-- Applied to prod manually; run db:types afterward.

create table if not exists public.chat_memories (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references public.users(id) on delete cascade,
  content text not null constraint chat_memories_content_len
    check (char_length(content) between 1 and 500),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);

alter table public.chat_memories enable row level security;

-- READ: only the author, inside their own org. Memories are personal
-- preferences — org peers and admins have no read path.
drop policy if exists chat_memories_select_own on public.chat_memories;
create policy chat_memories_select_own on public.chat_memories
  for select using (
    organization_id = public.current_organization_id()
    and user_id = auth.uid()
  );

-- INSERT: authors write only their own rows in their own org.
drop policy if exists chat_memories_insert_own on public.chat_memories;
create policy chat_memories_insert_own on public.chat_memories
  for insert with check (
    organization_id = public.current_organization_id()
    and user_id = auth.uid()
  );

-- UPDATE: soft delete / edit own rows only. No DELETE policy — forget sets
-- deleted_at, it never hard-deletes.
drop policy if exists chat_memories_update_own on public.chat_memories;
create policy chat_memories_update_own on public.chat_memories
  for update using (
    organization_id = public.current_organization_id()
    and user_id = auth.uid()
  ) with check (
    organization_id = public.current_organization_id()
    and user_id = auth.uid()
  );

create index if not exists chat_memories_org_user_live_idx
  on public.chat_memories (organization_id, user_id, created_at)
  where deleted_at is null;

-- Gate the remember/forget chat tools. Granted to EVERY role — a memory is the
-- caller's own private note (RLS above pins rows to their user id), so staff
-- manage theirs too. The capability exists for the write-tool convention
-- (every chat write is capability-gated), not to restrict anyone by default.
insert into role_capabilities (role, capability) values
  ('owner',   'chat.memory'),
  ('manager', 'chat.memory'),
  ('staff',   'chat.memory')
on conflict (role, capability) do nothing;
