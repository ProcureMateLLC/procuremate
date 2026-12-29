/**
 * When an annual auto-renewal reminder is owed.
 *
 * The published Auto Renewal Disclosure commits us to reminding every subscriber
 * of the fee, the billing frequency, and how to cancel "at least once every 12
 * months, for as long as the subscription continues" — a requirement of several
 * state automatic-renewal laws. "At least once every 12 months" is a deadline,
 * not a target, so the schedule below deliberately fires EARLY.
 *
 * Pure by design: the cron does the Stripe IO, this decides. Feeding it a clock
 * makes the year-boundary behaviour testable without waiting a year.
 */

/**
 * Send at ~11 months rather than 12. A 12-month interval leaves zero slack: one
 * skipped cron run, one Stripe outage, one deploy freeze, and the reminder lands
 * on day 366 — in breach. A month of headroom means roughly 30 daily attempts
 * can fail before the promise is broken.
 */
export const ANNUAL_REMINDER_INTERVAL_DAYS = 335;

/** The hard commitment the interval above protects. Never send later than this. */
export const ANNUAL_REMINDER_DEADLINE_DAYS = 365;

const DAY_MS = 86_400_000;

export interface ReminderClock {
  now: Date;
  /** When the subscription began — the clock start for a customer never reminded. */
  subscriptionStartedAt: Date;
  /** Last reminder we recorded sending, or null if we never have. */
  lastRemindedAt: Date | null;
}

/**
 * Days since the last reminder — or since the subscription started, for someone
 * who has never had one. A subscriber who signed up before reminders existed is
 * therefore due as soon as their first 11 months are up, not 11 months from now.
 */
export function daysSinceLastReminder(clock: ReminderClock): number {
  const since = clock.lastRemindedAt ?? clock.subscriptionStartedAt;
  return (clock.now.getTime() - since.getTime()) / DAY_MS;
}

/**
 * An unreadable clock counts as DUE.
 *
 * An Invalid Date anywhere makes `daysSinceLastReminder` return NaN, and every
 * `NaN >= x` is false — so a subscriber with a malformed `start_date` was
 * simultaneously never due AND never overdue. They would never be reminded, and
 * the alarm built to catch exactly that could never fire for them: the one
 * customer actually missing their notice was the one customer invisible to it.
 * Failing towards an extra email is the cheap direction.
 */
export function isAnnualReminderDue(clock: ReminderClock): boolean {
  const days = daysSinceLastReminder(clock);
  return !Number.isFinite(days) || days >= ANNUAL_REMINDER_INTERVAL_DAYS;
}

/**
 * True once a subscriber is past the 12-month promise — they should already have
 * been reminded. Surfaced so the cron can log it loudly: it means the reminder
 * job has been failing silently for a month, which is a compliance problem and
 * not merely a missed email.
 *
 * Also true for an unreadable clock, for the reason above: a broken clock must
 * trip the alarm rather than hide beneath it.
 */
export function isAnnualReminderOverdue(clock: ReminderClock): boolean {
  const days = daysSinceLastReminder(clock);
  return !Number.isFinite(days) || days >= ANNUAL_REMINDER_DEADLINE_DAYS;
}
