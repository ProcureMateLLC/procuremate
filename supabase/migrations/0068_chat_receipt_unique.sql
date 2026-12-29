-- =============================================================================
-- One receipt per chat proposal — close the confirm/cancel double-submit race.
--
-- A proposal is "resolved" by inserting a chat_messages row whose payload is
-- { kind: 'receipt', proposalRef: <proposal message id>, status: ... }. The
-- /confirm and /cancel routes guarded this with a read-then-insert idempotency
-- scan, which is a TOCTOU race: two concurrent confirms could both pass the
-- scan and both run the underlying write (double-applying an inventory change).
--
-- This unique partial index makes the receipt itself atomic: the second writer
-- gets a unique violation (SQLSTATE 23505), which the routes translate into a
-- 409 "Already resolved" — and, because the routes now insert the receipt as a
-- CLAIM before dispatching the write, the write runs exactly once.
--
-- proposalRef is a chat_messages.id (globally unique), so a proposal maps to at
-- most one receipt regardless of thread.
-- =============================================================================

-- 1. Drop any duplicate receipts that predate the constraint, keeping the
--    earliest per proposal so the index can be created.
delete from public.chat_messages c
using (
  select id,
         row_number() over (
           partition by (payload ->> 'proposalRef')
           order by created_at asc, id asc
         ) as rn
  from public.chat_messages
  where payload ->> 'kind' = 'receipt'
) dup
where c.id = dup.id
  and dup.rn > 1;

-- 2. Enforce at most one receipt per proposal.
create unique index if not exists chat_messages_one_receipt_per_proposal
  on public.chat_messages ((payload ->> 'proposalRef'))
  where (payload ->> 'kind') = 'receipt';
