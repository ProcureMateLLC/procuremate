-- =============================================================================
-- Performance touch-ups flagged by the database linter after migrations 0014/15.
--
-- 1. chat_threads_insert recomputed auth.uid() per-row. Wrap in (select auth.uid())
--    so Postgres caches the value for the duration of the statement.
-- 2. vendors.created_by FK has no covering index — adds one.
-- =============================================================================

drop policy if exists "chat_threads_insert" on public.chat_threads;
create policy "chat_threads_insert" on public.chat_threads
  for insert to authenticated
  with check (
    organization_id = current_organization_id()
    and created_by = (select auth.uid())
  );

create index if not exists vendors_created_by_idx on public.vendors(created_by);
