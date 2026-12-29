-- =============================================================================
-- Bug fix: chat_messages was missing an UPDATE RLS policy.
--
-- Migration 0014 created chat_messages with select / insert / delete policies
-- but no UPDATE policy (chat_threads got one; chat_messages was overlooked).
-- The chat proposal-confirm route (app/api/chat/proposals/[messageId]/confirm)
-- optimistically inserts a "confirmed" receipt, then — if the write dispatch
-- throws — downgrades that row to a "failed" receipt with an in-place UPDATE
-- using the user-scoped client. With RLS enabled and no UPDATE policy, that
-- UPDATE silently matches 0 rows, so the failure was never persisted and the
-- route returned the optimistic success receipt: every failed write-confirm
-- was reported (and stored) as a success. The same gap silently no-ops the
-- find-savings dynamic-receipt text update on the success path.
--
-- Add the missing UPDATE policy, org-scoped to mirror chat_threads_update and
-- the existing chat_messages select/insert/delete policies.
--
-- Idempotent (drop-if-exists before create): this policy is applied out-of-band
-- to the live project before merge, so `supabase db push` must be able to re-run
-- this file on deploy without failing on an already-existing policy.
-- =============================================================================

drop policy if exists "chat_messages_update" on public.chat_messages;
create policy "chat_messages_update" on public.chat_messages
  for update to authenticated
  using (organization_id = current_organization_id())
  with check (organization_id = current_organization_id());
