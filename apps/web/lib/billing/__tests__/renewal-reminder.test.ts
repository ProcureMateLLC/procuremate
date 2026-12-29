import { describe, it, expect } from 'vitest';
import {
  ANNUAL_REMINDER_DEADLINE_DAYS,
  ANNUAL_REMINDER_INTERVAL_DAYS,
  daysSinceLastReminder,
  isAnnualReminderDue,
  isAnnualReminderOverdue,
} from '@/lib/billing/renewal-reminder';

const DAY_MS = 86_400_000;
const NOW = new Date('2026-08-17T12:00:00.000Z');
const daysAgo = (n: number) => new Date(NOW.getTime() - n * DAY_MS);

describe('billing/renewal-reminder', () => {
  it('fires before the 12-month promise, not on it', () => {
    expect(ANNUAL_REMINDER_INTERVAL_DAYS).toBeLessThan(ANNUAL_REMINDER_DEADLINE_DAYS);
    // Enough slack that a month of failed runs still lands inside the promise.
    expect(ANNUAL_REMINDER_DEADLINE_DAYS - ANNUAL_REMINDER_INTERVAL_DAYS).toBeGreaterThanOrEqual(
      30,
    );
  });

  it('is not due for a subscription that just started', () => {
    expect(
      isAnnualReminderDue({
        now: NOW,
        subscriptionStartedAt: daysAgo(1),
        lastRemindedAt: null,
      }),
    ).toBe(false);
  });

  it('measures from the subscription start when nobody has ever been reminded', () => {
    // Someone who subscribed before reminders existed is owed one as soon as
    // their first 11 months are up — not 11 months from today.
    expect(
      isAnnualReminderDue({
        now: NOW,
        subscriptionStartedAt: daysAgo(ANNUAL_REMINDER_INTERVAL_DAYS + 1),
        lastRemindedAt: null,
      }),
    ).toBe(true);
    expect(
      daysSinceLastReminder({
        now: NOW,
        subscriptionStartedAt: daysAgo(400),
        lastRemindedAt: null,
      }),
    ).toBeCloseTo(400, 5);
  });

  it('measures from the LAST reminder once one has been sent', () => {
    const longLived = {
      now: NOW,
      subscriptionStartedAt: daysAgo(1200),
      lastRemindedAt: daysAgo(10),
    };
    // Started years ago, but reminded 10 days ago → not due. Without this the
    // cron would re-send to every long-standing customer on every run.
    expect(isAnnualReminderDue(longLived)).toBe(false);
    expect(daysSinceLastReminder(longLived)).toBeCloseTo(10, 5);
  });

  it('is due again a year after the previous reminder', () => {
    expect(
      isAnnualReminderDue({
        now: NOW,
        subscriptionStartedAt: daysAgo(1200),
        lastRemindedAt: daysAgo(ANNUAL_REMINDER_INTERVAL_DAYS),
      }),
    ).toBe(true);
  });

  it('is exactly on the boundary at the interval, inclusive', () => {
    const atBoundary = {
      now: NOW,
      subscriptionStartedAt: daysAgo(ANNUAL_REMINDER_INTERVAL_DAYS),
      lastRemindedAt: null,
    };
    expect(isAnnualReminderDue(atBoundary)).toBe(true);
    expect(isAnnualReminderDue({ ...atBoundary, subscriptionStartedAt: daysAgo(334.9) })).toBe(
      false,
    );
  });

  it('flags a subscriber who has slipped past the 12-month promise', () => {
    const overdue = {
      now: NOW,
      subscriptionStartedAt: daysAgo(1200),
      lastRemindedAt: daysAgo(370),
    };
    expect(isAnnualReminderOverdue(overdue)).toBe(true);
    // Overdue implies due — an overdue customer must still get the email.
    expect(isAnnualReminderDue(overdue)).toBe(true);

    expect(isAnnualReminderOverdue({ ...overdue, lastRemindedAt: daysAgo(340) })).toBe(false);
  });

  // The due boundary was pinned exactly; this one was only bracketed at 370/340,
  // so a `>` for `>=` or an off-by-one in the deadline slipped through.
  it('is exactly on the deadline boundary at 365, inclusive', () => {
    const at = { now: NOW, subscriptionStartedAt: daysAgo(1200), lastRemindedAt: daysAgo(365) };
    expect(isAnnualReminderOverdue(at)).toBe(true);
    expect(isAnnualReminderOverdue({ ...at, lastRemindedAt: daysAgo(364.9) })).toBe(false);
  });

  /**
   * An unreadable clock must fail towards sending.
   *
   * `daysSinceLastReminder` returns NaN for an Invalid Date, and every
   * `NaN >= x` is false — so this subscriber was never due AND never overdue.
   * They would silently never be reminded again, and the alarm built to catch a
   * missed reminder could not fire for them either: the one customer actually
   * missing their notice was the one customer invisible to it.
   */
  it('treats an unreadable clock as both due and overdue', () => {
    const broken = {
      now: NOW,
      subscriptionStartedAt: new Date(Number.NaN),
      lastRemindedAt: null,
    };
    expect(daysSinceLastReminder(broken)).toBeNaN();
    expect(isAnnualReminderDue(broken)).toBe(true);
    expect(isAnnualReminderOverdue(broken)).toBe(true);
  });

  it('treats an unreadable last-reminded stamp the same way', () => {
    const broken = {
      now: NOW,
      subscriptionStartedAt: daysAgo(1200),
      lastRemindedAt: new Date('not a date'),
    };
    expect(isAnnualReminderDue(broken)).toBe(true);
    expect(isAnnualReminderOverdue(broken)).toBe(true);
  });
});
