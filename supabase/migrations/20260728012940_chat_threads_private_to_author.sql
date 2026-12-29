-- =============================================================================
-- Argus conversations become private to their author.
--
-- 0014 scoped chat_threads / chat_messages to the ORG only, so every member
-- could read every other member's assistant conversations — including the
-- invoices and shelf photos they attached, and any staged write proposals.
-- chat_memories (20260717120000) takes the opposite posture and says so
-- explicitly: "org peers and admins have no read path." A conversation is at
-- least as personal as a standing note, so the two now agree.
--
-- chat_threads keys off created_by (NOT NULL since 0014, so there is nothing to
-- backfill and no row becomes orphaned). chat_messages has no author column, so
-- it reaches its thread with an EXISTS join — which also closes the gap where a
-- user could INSERT messages into somebody else's thread, since the old insert
-- policy checked only the org.
--
-- Every predicate uses the `(select …)` InitPlan form established by
-- 20260720120100_chat_memories_rls_initplan_fix so auth/org lookups are
-- evaluated once per statement rather than once per row (the auth_rls_initplan
-- advisor). The supporting indexes already exist: chat_threads_user_idx leads
-- with created_by, and chat_messages_thread_idx leads with thread_id.
--
-- Org scoping is retained alongside the author check — defence in depth, so a
-- cross-org row is unreachable even if a user id were somehow reused.
--
-- Idempotent (drop policy if exists before create).
-- =============================================================================

-- ── chat_threads: the author's own threads, in their own org ────────────────
drop policy if exists "chat_threads_select" on public.chat_threads;
create policy "chat_threads_select" on public.chat_threads
  for select to authenticated
  using (
    organization_id = (select public.current_organization_id())
    and created_by = (select auth.uid())
  );

drop policy if exists "chat_threads_insert" on public.chat_threads;
create policy "chat_threads_insert" on public.chat_threads
  for insert to authenticated
  with check (
    organization_id = (select public.current_organization_id())
    and created_by = (select auth.uid())
  );

drop policy if exists "chat_threads_update" on public.chat_threads;
create policy "chat_threads_update" on public.chat_threads
  for update to authenticated
  using (
    organization_id = (select public.current_organization_id())
    and created_by = (select auth.uid())
  )
  with check (
    organization_id = (select public.current_organization_id())
    and created_by = (select auth.uid())
  );

drop policy if exists "chat_threads_delete" on public.chat_threads;
create policy "chat_threads_delete" on public.chat_threads
  for delete to authenticated
  using (
    organization_id = (select public.current_organization_id())
    and created_by = (select auth.uid())
  );

-- ── chat_messages: reachable only through a thread the caller authored ──────
-- The EXISTS subquery is the whole point: without it, message rows stay
-- org-readable and the thread-level restriction above is cosmetic.
drop policy if exists "chat_messages_select" on public.chat_messages;
create policy "chat_messages_select" on public.chat_messages
  for select to authenticated
  using (
    organization_id = (select public.current_organization_id())
    and exists (
      select 1 from public.chat_threads t
       where t.id = chat_messages.thread_id
         and t.created_by = (select auth.uid())
    )
  );

drop policy if exists "chat_messages_insert" on public.chat_messages;
create policy "chat_messages_insert" on public.chat_messages
  for insert to authenticated
  with check (
    organization_id = (select public.current_organization_id())
    and exists (
      select 1 from public.chat_threads t
       where t.id = chat_messages.thread_id
         and t.created_by = (select auth.uid())
    )
  );

-- Receipts are written by downgrading a claim row in place (see 0070), so the
-- confirm route needs UPDATE on the caller's own messages.
drop policy if exists "chat_messages_update" on public.chat_messages;
create policy "chat_messages_update" on public.chat_messages
  for update to authenticated
  using (
    organization_id = (select public.current_organization_id())
    and exists (
      select 1 from public.chat_threads t
       where t.id = chat_messages.thread_id
         and t.created_by = (select auth.uid())
    )
  )
  with check (
    organization_id = (select public.current_organization_id())
    and exists (
      select 1 from public.chat_threads t
       where t.id = chat_messages.thread_id
         and t.created_by = (select auth.uid())
    )
  );

drop policy if exists "chat_messages_delete" on public.chat_messages;
create policy "chat_messages_delete" on public.chat_messages
  for delete to authenticated
  using (
    organization_id = (select public.current_organization_id())
    and exists (
      select 1 from public.chat_threads t
       where t.id = chat_messages.thread_id
         and t.created_by = (select auth.uid())
    )
  );
