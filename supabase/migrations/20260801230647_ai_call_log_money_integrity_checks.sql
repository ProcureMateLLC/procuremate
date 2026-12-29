-- 20260801230647_ai_call_log_money_integrity_checks.sql
--
-- Two integrity gaps on the AI spend ledger, both of which yield FREE AI silently.
--
-- 1. cost_micros had no lower bound. A negative value reduces the month's
--    sum(cost_micros), i.e. it CREDITS the org — spend that pays for itself.
--    buildCreditState then clamps the negative total to 0 via nonNegative(),
--    so the meter reads "fully stocked" and the gate never fires.
--
-- 2. funded_by had no domain. Both balance sums filter on
--    `funded_by = 'included'` / `= 'purchased'`, so any third value drops the
--    row out of BOTH sums: the call is billed to nobody and never appears in
--    the balance. Invisible free AI.
--
-- 3. kind likewise had no domain; an unexpected value silently creates a
--    phantom bucket in the "where did my $10 go" breakdown.
--
-- NULL passes a CHECK, so the pre-existing rows (which carry none of these
-- columns) remain valid — metering starts from 20260801204633 forward.

alter table public.ai_call_log
  drop constraint if exists ai_call_log_cost_micros_non_negative;
alter table public.ai_call_log
  add constraint ai_call_log_cost_micros_non_negative
  check (cost_micros is null or cost_micros >= 0);

alter table public.ai_call_log
  drop constraint if exists ai_call_log_funded_by_domain;
alter table public.ai_call_log
  add constraint ai_call_log_funded_by_domain
  check (funded_by is null or funded_by in ('included', 'purchased'));

alter table public.ai_call_log
  drop constraint if exists ai_call_log_kind_domain;
alter table public.ai_call_log
  add constraint ai_call_log_kind_domain
  check (kind is null or kind in ('chat', 'invoice', 'vision', 'research', 'onboarding'));
