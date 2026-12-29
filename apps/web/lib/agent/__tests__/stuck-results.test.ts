import { describe, expect, it } from 'vitest';
import {
  STUCK_RESULT_MAX_AGE_MS,
  STUCK_RESULT_MIN_AGE_MS,
  STUCK_RESULT_OVERDUE_REPORT_WINDOW_MS,
  STUCK_RESULT_SWEEP_NEWEST,
  STUCK_RESULT_SWEEP_OLDEST,
  planStuckResultSweep,
  type StuckResultRow,
} from '../stuck-results';

const NOW = new Date('2026-10-18T12:00:00.000Z');
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const ELIGIBLE_ORGS = new Set(['eligible-org']);

function row(id: string, ageMs: number, organizationId = 'eligible-org'): StuckResultRow {
  return {
    id,
    organization_id: organizationId,
    created_at: new Date(NOW.getTime() - ageMs).toISOString(),
  };
}

describe('planStuckResultSweep', () => {
  it('exports the bounded recovery and reporting policy', () => {
    expect(STUCK_RESULT_MIN_AGE_MS).toBe(10 * MINUTE);
    expect(STUCK_RESULT_MAX_AGE_MS).toBe(24 * HOUR);
    expect(STUCK_RESULT_OVERDUE_REPORT_WINDOW_MS).toBe(20 * MINUTE);
    expect(STUCK_RESULT_SWEEP_OLDEST).toBe(40);
    expect(STUCK_RESULT_SWEEP_NEWEST).toBe(10);
  });

  it('includes a row at ten minutes, but excludes younger rows', () => {
    const rows = [
      row('nine-minutes', 9 * MINUTE),
      row('just-young', 10 * MINUTE - 1),
      row('ten-minutes', 10 * MINUTE),
    ];
    expect(planStuckResultSweep(rows, NOW, ELIGIBLE_ORGS)).toEqual({
      regate: [rows[2]],
      overdue: [],
    });
  });

  it('re-gates rows under twenty-four hours, but never at or beyond that boundary', () => {
    const rows = [
      row('almost-day', 23 * HOUR + 59 * MINUTE),
      row('last-millisecond', 24 * HOUR - 1),
      row('one-day', 24 * HOUR),
      row('past-day', 24 * HOUR + 1),
    ];
    const plan = planStuckResultSweep(rows, NOW, ELIGIBLE_ORGS);
    expect(plan.regate.map(({ id }) => id)).toEqual(['last-millisecond', 'almost-day']);
    expect(plan.overdue.map(({ id }) => id).sort()).toEqual(['one-day', 'past-day']);
  });

  it('excludes organizations without eligibility from both result groups', () => {
    const rows = [
      row('allowed-recent', HOUR),
      row('allowed-overdue', 24 * HOUR),
      row('deleted-recent', HOUR, 'deleted-org'),
      row('deleted-overdue', 24 * HOUR, 'deleted-org'),
      row('no-plan-recent', HOUR, 'no-plan-org'),
      row('no-plan-overdue', 24 * HOUR, 'no-plan-org'),
    ];
    const plan = planStuckResultSweep(rows, NOW, ELIGIBLE_ORGS);
    expect(plan.regate.map(({ id }) => id)).toEqual(['allowed-recent']);
    expect(plan.overdue.map(({ id }) => id)).toEqual(['allowed-overdue']);
    expect(planStuckResultSweep(rows, NOW, new Set())).toEqual({ regate: [], overdue: [] });
  });

  it('returns re-gates oldest first without reordering its input', () => {
    const rows = [row('newest', 10 * MINUTE), row('oldest', 3 * HOUR), row('middle', HOUR)];
    const original = [...rows];
    expect(planStuckResultSweep(rows, NOW, ELIGIBLE_ORGS).regate.map(({ id }) => id)).toEqual([
      'oldest',
      'middle',
      'newest',
    ]);
    expect(rows).toEqual(original);
  });

  it('selects the forty oldest plus ten newest rows, skipping the middle backlog', () => {
    const oldest = Array.from({ length: 40 }, (_, i) => row(`old-${i}`, (120 + i) * MINUTE));
    const middle = Array.from({ length: 15 }, (_, i) => row(`middle-${i}`, (60 + i) * MINUTE));
    const newest = Array.from({ length: 10 }, (_, i) => row(`new-${i}`, (10 + i) * MINUTE));
    const plan = planStuckResultSweep([...newest, ...oldest, ...middle], NOW, ELIGIBLE_ORGS);
    expect(plan.regate.map(({ id }) => id)).toEqual([
      ...Array.from({ length: 40 }, (_, i) => `old-${39 - i}`),
      ...Array.from({ length: 10 }, (_, i) => `new-${9 - i}`),
    ]);
    expect(plan.regate).toHaveLength(50);
  });

  it.each([0, 1, 39, 40, 41, 49, 50])(
    'includes each candidate once when there are %i rows',
    (count) => {
      const rows = Array.from({ length: count }, (_, i) => row(`row-${i}`, (10 + i) * MINUTE));
      const plan = planStuckResultSweep(rows, NOW, ELIGIBLE_ORGS);
      expect(plan.regate).toEqual([...rows].reverse());
      expect(new Set(plan.regate.map(({ id }) => id)).size).toBe(count);
    },
  );

  it('does not let sixty older rows starve a newly stuck row, with stable age ties', () => {
    const old = Array.from({ length: 60 }, (_, i) => row(`old-${i}`, 2 * HOUR));
    const fresh = row('newly-stuck', 11 * MINUTE);
    const plan = planStuckResultSweep([...old, fresh], NOW, ELIGIBLE_ORGS);
    expect(plan.regate).toHaveLength(50);
    expect(plan.regate.slice(0, 40)).toEqual(old.slice(0, 40));
    expect(plan.regate.at(-1)).toEqual(fresh);
  });

  it('does not let sixty expired rows consume space for a recent row', () => {
    const old = Array.from({ length: 60 }, (_, i) => row(`old-${i}`, 25 * HOUR + i * MINUTE));
    const recent = row('recent', 20 * MINUTE);
    expect(planStuckResultSweep([...old, recent], NOW, ELIGIBLE_ORGS)).toEqual({
      regate: [recent],
      overdue: [],
    });
  });

  it('reports only the twenty-minute window starting at twenty-four hours', () => {
    const rows = [
      row('not-overdue', 24 * HOUR - 1),
      row('crossed-now', 24 * HOUR),
      row('last-report-millisecond', 24 * HOUR + 20 * MINUTE - 1),
      row('past-report-window', 24 * HOUR + 20 * MINUTE),
      row('twenty-five-hours', 25 * HOUR),
    ];
    const plan = planStuckResultSweep(rows, NOW, ELIGIBLE_ORGS);
    expect(plan.overdue.map(({ id }) => id).sort()).toEqual([
      'crossed-now',
      'last-report-millisecond',
    ]);
  });

  it('excludes invalid and future timestamps', () => {
    const rows = [
      { id: 'invalid', organization_id: 'eligible-org', created_at: 'not-a-date' },
      row('future', -MINUTE),
      row('just-created', 0),
    ];
    expect(planStuckResultSweep(rows, NOW, ELIGIBLE_ORGS)).toEqual({ regate: [], overdue: [] });
  });
});
