-- 0096_invoice_paid_at.sql
-- Track real invoice payment state, decoupled from review_status.
--
-- Until now the UI treated review_status='approved' (line items applied to
-- inventory) as "paid" — conflating two distinct concepts. Add an explicit
-- paid_at timestamp so "Mark as paid" becomes a deliberate, persisted action.
-- The existing invoices_update RLS policy already scopes writes to the owning
-- org, so no new policy or RPC is required.
--
-- Idempotent on purpose: this column is additive and the backfill only fills
-- NULLs, so re-running the migration (e.g. a db-push that re-evaluates it) is
-- a safe no-op.

alter table public.invoices
  add column if not exists paid_at timestamptz;

comment on column public.invoices.paid_at is
  'When a user marked this invoice paid. NULL = unpaid. Independent of review_status, which tracks whether line items were applied to inventory.';

-- Backfill: preserve the current displayed behavior (approved == paid) so no
-- existing invoice visibly flips to "unpaid" when the new derive logic ships.
update public.invoices
  set paid_at = coalesce(extracted_at, created_at)
  where review_status = 'approved'
    and paid_at is null;
