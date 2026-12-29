import { describe, expect, it } from 'vitest';
import { deriveCountFreshness } from '../count-freshness';

const NOW = '2026-09-02T12:00:00.000Z';
const DAY_MS = 86_400_000;

/** An ISO timestamp `days` whole days (plus `extraMs`) before NOW. */
function daysAgo(days: number, extraMs = 0): string {
  return new Date(Date.parse(NOW) - days * DAY_MS - extraMs).toISOString();
}

function at(days: number, extraMs = 0) {
  return deriveCountFreshness({
    lastCountedAt: daysAgo(days, extraMs),
    lastCountDrift: { differed: 0, lines: 4 },
    now: NOW,
  });
}

describe('deriveCountFreshness', () => {
  it('reads a room with no commit as never counted, with no sublabel', () => {
    expect(deriveCountFreshness({ lastCountedAt: null, lastCountDrift: null, now: NOW })).toEqual({
      tier: 'never',
      label: 'Never counted',
      sublabel: null,
      lastCountedAt: null,
      lastCountDrift: null,
    });
  });

  it('carries the timestamp and drift through unchanged', () => {
    const lastCountedAt = daysAgo(3);
    expect(
      deriveCountFreshness({ lastCountedAt, lastCountDrift: { differed: 2, lines: 9 }, now: NOW }),
    ).toMatchObject({ lastCountedAt, lastCountDrift: { differed: 2, lines: 9 } });
  });

  describe('fresh (0–7 whole days)', () => {
    it('says today for a count earlier the same day', () => {
      expect(at(0, 5 * 60 * 60 * 1000)).toMatchObject({ tier: 'fresh', label: 'Counted today' });
    });

    it('says yesterday for one whole day', () => {
      expect(at(1)).toMatchObject({ tier: 'fresh', label: 'Counted yesterday' });
    });

    it('counts whole days from two up to seven', () => {
      expect(at(2)).toMatchObject({ tier: 'fresh', label: 'Counted 2 days ago' });
      expect(at(7)).toMatchObject({ tier: 'fresh', label: 'Counted 7 days ago' });
      // Seven days and a few hours is still seven whole days.
      expect(at(7, 6 * 60 * 60 * 1000)).toMatchObject({
        tier: 'fresh',
        label: 'Counted 7 days ago',
      });
    });

    it('clamps a future timestamp to today rather than going negative', () => {
      expect(
        deriveCountFreshness({
          lastCountedAt: '2026-09-03T12:00:00.000Z',
          lastCountDrift: { differed: 0, lines: 1 },
          now: NOW,
        }),
      ).toMatchObject({ tier: 'fresh', label: 'Counted today' });
    });
  });

  describe('aging (8–30 whole days)', () => {
    it('turns aging on the eighth day', () => {
      expect(at(8)).toMatchObject({ tier: 'aging', label: 'Counted 8 days ago' });
    });

    it('keeps counting days through thirteen', () => {
      expect(at(13)).toMatchObject({ tier: 'aging', label: 'Counted 13 days ago' });
    });

    it('switches to whole weeks at fourteen days', () => {
      expect(at(14)).toMatchObject({ tier: 'aging', label: 'Counted 2 weeks ago' });
      expect(at(20)).toMatchObject({ tier: 'aging', label: 'Counted 2 weeks ago' });
      expect(at(21)).toMatchObject({ tier: 'aging', label: 'Counted 3 weeks ago' });
    });

    it('is still aging on day thirty', () => {
      expect(at(30)).toMatchObject({ tier: 'aging', label: 'Counted 4 weeks ago' });
    });
  });

  describe('stale (more than 30 whole days)', () => {
    it('turns stale on day thirty-one, in weeks', () => {
      expect(at(31)).toMatchObject({ tier: 'stale', label: 'Not counted in 4 weeks' });
    });

    it('counts weeks through day eighty-nine', () => {
      expect(at(42)).toMatchObject({ tier: 'stale', label: 'Not counted in 6 weeks' });
      expect(at(89)).toMatchObject({ tier: 'stale', label: 'Not counted in 12 weeks' });
    });

    it('switches to whole months at ninety days', () => {
      expect(at(90)).toMatchObject({ tier: 'stale', label: 'Not counted in 3 months' });
      expect(at(400)).toMatchObject({ tier: 'stale', label: 'Not counted in 13 months' });
    });
  });

  describe('sublabel (what the last count found)', () => {
    function drift(differed: number) {
      return deriveCountFreshness({
        lastCountedAt: daysAgo(1),
        lastCountDrift: { differed, lines: 12 },
        now: NOW,
      }).sublabel;
    }

    it('reads a clean count as matched', () => {
      expect(drift(0)).toBe('Last count matched');
    });

    it('names a single difference in the singular', () => {
      expect(drift(1)).toBe('Last count found 1 difference');
    });

    it('counts several differences', () => {
      expect(drift(3)).toBe('Last count found 3 differences');
      expect(drift(12)).toBe('Last count found 12 differences');
    });

    it('has nothing to say when a count exists but its drift is unknown', () => {
      expect(
        deriveCountFreshness({ lastCountedAt: daysAgo(1), lastCountDrift: null, now: NOW })
          .sublabel,
      ).toBeNull();
    });
  });
});
