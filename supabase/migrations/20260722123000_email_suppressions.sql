-- 20260722123000_email_suppressions.sql
-- (Renumbered off 20260722120000 to avoid a version collision with #454's
--  20260722120000_inference_review_row_locks.sql before both land on main.)
-- Email bounce/complaint suppression list — the second half of one-click
-- unsubscribe (the RFC 8058 List-Unsubscribe header shipped in the first half).
-- Keyed by the email ADDRESS, not the org: a hard bounce or spam complaint makes
-- that address undeliverable EVERYWHERE, so suppression is global, not tenant-
-- scoped. The Resend webhook (/api/webhooks/resend) upserts a row on a HARD
-- `email.bounced` and on `email.complained`; the notifications cron loads the set
-- once per run and skips any suppressed recipient before send. Only the service
-- role touches this table — RLS is ON with NO policies, so authenticated users
-- get no access at all. Idempotent DDL (safe to re-run).
create table if not exists public.email_suppressions (
  email text primary key,
  reason text not null check (reason in ('bounce', 'complaint')),
  created_at timestamptz not null default now()
);

alter table public.email_suppressions enable row level security;
