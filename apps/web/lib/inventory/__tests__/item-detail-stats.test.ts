import { describe, it, expect } from 'vitest';
import {
  ACQUISITION_SOURCES,
  computeUsageTrend,
  humanizeChangeSource,
  lastChangeLine,
} from '../item-detail-stats';

const NOW = new Date('2026-07-13T12:00:00Z');
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000).toISOString();
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000).toISOString();

describe('lastChangeLine', () => {
  // The line under the count used to read "Updated manually" for every item
  // without a legacy camera zone, so a count a camera just changed said the
  // opposite of what happened.
  it('names the camera when a camera change is the newest ledger entry', () => {
    expect(
      lastChangeLine({ quantity_delta: -1, created_at: minutesAgo(2), source: 'camera' }, NOW),
    ).toBe('Last change: camera · 2 minutes ago');
  });

  it('names a manual adjustment as one', () => {
    expect(
      lastChangeLine({ quantity_delta: 4, created_at: daysAgo(3), source: 'manual' }, NOW),
    ).toBe('Last change: manual adjustment · 3 days ago');
  });

  it('spells an unlabelled source in plain words', () => {
    expect(
      lastChangeLine({ quantity_delta: -2, created_at: daysAgo(1), source: 'correction' }, NOW),
    ).toBe('Last change: correction · 1 day ago');
  });

  it('claims nothing when the ledger has no row', () => {
    expect(lastChangeLine(null, NOW)).toBe('No changes recorded yet');
    expect(lastChangeLine({ quantity_delta: 1, created_at: null, source: 'camera' }, NOW)).toBe(
      'No changes recorded yet',
    );
  });
});

describe('humanizeChangeSource', () => {
  it('uses the page vocabulary, and plain words for anything else', () => {
    expect(humanizeChangeSource('vendor_delivery')).toBe('delivery');
    expect(humanizeChangeSource('kitchen_use')).toBe('kitchen use');
    expect(humanizeChangeSource('some_new_source')).toBe('some new source');
  });
});

describe('ACQUISITION_SOURCES', () => {
  it('covers purchases, deliveries, and grants — never transfers or recounts', () => {
    expect(ACQUISITION_SOURCES).toEqual(
      expect.arrayContaining(['purchased', 'vendor_delivery', 'grant_funded']),
    );
    // The founder-flagged case: a transfer INTO the room is NOT "bought".
    for (const notBought of ['transfer', 'internal_transfer', 'manual', 'camera', 'return']) {
      expect(ACQUISITION_SOURCES).not.toContain(notBought);
    }
  });
});

describe('computeUsageTrend', () => {
  it('is null with no consumption at all (no fake "steady")', () => {
    expect(computeUsageTrend([], NOW)).toBeNull();
  });

  it('is null when all usage is recent — no baseline to compare', () => {
    const rows = [{ quantity_delta: -5, created_at: daysAgo(3), source: 'manual' }];
    expect(computeUsageTrend(rows, NOW)).toBeNull();
  });

  it('reads steady when the two windows are close', () => {
    const rows = [
      { quantity_delta: -10, created_at: daysAgo(20), source: 'manual' },
      { quantity_delta: -11, created_at: daysAgo(5), source: 'manual' },
    ];
    expect(computeUsageTrend(rows, NOW)).toBe('steady');
  });

  it('reads up when recent consumption clearly outpaces the prior window', () => {
    const rows = [
      { quantity_delta: -4, created_at: daysAgo(20), source: 'manual' },
      { quantity_delta: -10, created_at: daysAgo(2), source: 'manual' },
    ];
    expect(computeUsageTrend(rows, NOW)).toBe('up');
  });

  it('reads down when usage dropped off', () => {
    const rows = [
      { quantity_delta: -10, created_at: daysAgo(18), source: 'manual' },
      { quantity_delta: -2, created_at: daysAgo(4), source: 'manual' },
    ];
    expect(computeUsageTrend(rows, NOW)).toBe('down');
  });

  it('ignores restocks (positive deltas) in both windows', () => {
    const rows = [
      { quantity_delta: -10, created_at: daysAgo(20), source: 'manual' },
      { quantity_delta: 50, created_at: daysAgo(19), source: 'purchased' },
      { quantity_delta: -9, created_at: daysAgo(6), source: 'manual' },
      { quantity_delta: 30, created_at: daysAgo(5), source: 'purchased' },
    ];
    expect(computeUsageTrend(rows, NOW)).toBe('steady');
  });
});
