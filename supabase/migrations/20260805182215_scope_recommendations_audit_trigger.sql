-- Stop the recommendations audit trigger from logging machine churn.
--
-- THE NUMBERS
-- `audit_log` is 36 MB of a 60 MB database. Of its 84,395 rows, 76,689 —
-- **90.9%** — are `update`/`recommendations`, against a table holding 111 live
-- rows. Only 3 rows in the whole table are older than 90 days, so this is not an
-- age problem and a time-based retention policy would reclaim essentially
-- nothing. It is one writer.
--
-- WHERE THEY COME FROM
-- `/api/cron/urgency-sweep` runs every 30 minutes and calls
-- engine_update_rec_urgency(), whose entire write is:
--
--   update recommendations
--      set urgency_level = …, days_until_stockout = …, updated_at = now()
--
-- `trg_audit_row` fires AFTER UPDATE unconditionally, so every sweep stamps an
-- audit row per recommendation. Nobody performed an action; the engine
-- recomputed a projection. An audit trail that records the machine talking to
-- itself 2,500 times a day is not a trail anyone can read.
--
-- WHY `status` IS THE RIGHT DISCRIMINATOR
-- Every human decision on a recommendation changes `status`, verified against
-- each RPC's SET clause:
--
--   accept_recommendation    → status = 'accepted'
--   dismiss_recommendation   → status = 'dismissed'
--   snooze_recommendation    → status = 'snoozed'
--   unsnooze_recommendation  → status = 'active'
--   rec_receive              → status = 'received' | 'reconciled'
--   engine_expire_stale      → status = 'expired'
--
-- The only writers that do NOT touch `status` are the two machine ones:
-- engine_update_rec_urgency (urgency_level, days_until_stockout) and
-- engine_set_verdict (verdict fields). Gating on `status` therefore keeps 100%
-- of the human-decision trail and drops 100% of the recomputation noise.
--
-- This matters because the row trigger is the ONLY audit source for
-- recommendations — none of the lifecycle RPCs call audit_log_write() directly.
-- Dropping the trigger outright would have silently deleted the accept/dismiss/
-- receive trail along with the noise, which is why it is scoped rather than
-- removed.
--
-- INSERT stays unconditional: a WHEN clause cannot reference OLD on INSERT, and
-- a recommendation appearing IS the event worth recording. Hence two triggers
-- where there was one.
--
-- Scoped to `recommendations` only. The other ten tables carrying trg_audit_row
-- are human-write-driven and are left exactly as they are.
--
-- This stops the bleeding; it does not reclaim the 76,689 rows already written.
-- Deleting those is a separate, destructive decision.

drop trigger if exists trg_audit_row on recommendations;

create trigger trg_audit_row_insert
  after insert on recommendations
  for each row
  execute function tr_audit_row();

create trigger trg_audit_row_update
  after update on recommendations
  for each row
  when (old.status is distinct from new.status)
  execute function tr_audit_row();

comment on trigger trg_audit_row_update on recommendations is
  'Audits status transitions only. The urgency sweep rewrites urgency_level/'
  'days_until_stockout every 30 min; auditing that produced 91% of audit_log. '
  'Every human decision changes status, so nothing readable is lost.';
