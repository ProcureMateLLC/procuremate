-- 20260720120100_chat_memories_rls_initplan_fix.sql
-- Perf: stop chat_memories RLS from re-evaluating auth/org functions per row.
--
-- The chat_memories policies (20260717120000) call current_organization_id() and
-- auth.uid() bare, so Postgres re-evaluates them for every candidate row — the
-- `auth_rls_initplan` advisor warning. Wrapping each in a scalar subselect
-- `(select …)` makes the planner evaluate it ONCE as an InitPlan and reuse the
-- result. Semantics are identical (both are stable within a statement); this is
-- the Supabase-recommended rewrite. Row visibility is unchanged: a caller still
-- sees only their own rows in their own org.
--
-- Also adds a covering index on the user_id foreign key (chat_memories_user_id_fkey
-- was unindexed — the `unindexed_foreign_keys` advisor); the existing composite
-- index leads with organization_id and doesn't cover user_id lookups.
--
-- Idempotent (drop policy if exists / create index if not exists).

drop policy if exists chat_memories_select_own on public.chat_memories;
create policy chat_memories_select_own on public.chat_memories
  for select using (
    organization_id = (select public.current_organization_id())
    and user_id = (select auth.uid())
  );

drop policy if exists chat_memories_insert_own on public.chat_memories;
create policy chat_memories_insert_own on public.chat_memories
  for insert with check (
    organization_id = (select public.current_organization_id())
    and user_id = (select auth.uid())
  );

drop policy if exists chat_memories_update_own on public.chat_memories;
create policy chat_memories_update_own on public.chat_memories
  for update using (
    organization_id = (select public.current_organization_id())
    and user_id = (select auth.uid())
  ) with check (
    organization_id = (select public.current_organization_id())
    and user_id = (select auth.uid())
  );

create index if not exists chat_memories_user_id_idx
  on public.chat_memories (user_id);
