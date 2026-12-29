import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import {
  suggestMoveQuantity,
  RECENT_TRANSFER_WINDOW,
  type PastTransfer,
} from '../suggest-move-quantity';

const SOAP = { productKey: 'soap', toRoomId: 'room3' };
const NOW = new Date('2026-07-15T00:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;

beforeEach(() => {
  // Exercise the default clock against the same date as this history fixture.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

const past = (quantity: number, at: string, over: Partial<PastTransfer> = {}): PastTransfer => ({
  productKey: 'soap',
  toRoomId: 'room3',
  quantity,
  at,
  ...over,
});

// The day these tests are set on. `daysAgo` counts back from it, and the clock is
// pinned to it below: the 120-day window is measured from "now", so against the
// real clock the oldest fixtures aged out of it on 2026-10-28 and the suite broke.
const TODAY = new Date(Date.UTC(2026, 6, 15));

// Descending days ago → an ISO timestamp, so tests read in plain language.
const daysAgo = (n: number) => new Date(NOW.getTime() - n * DAY_MS).toISOString();

describe('suggestMoveQuantity', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(TODAY);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('suggests what they usually send', () => {
    const s = suggestMoveQuantity(
      [past(12, daysAgo(1)), past(12, daysAgo(8)), past(12, daysAgo(15))],
      SOAP,
    );
    expect(s).toEqual({ quantity: 12, basis: 'usual', samples: 3 });
  });

  it('suggests the most common amount, not the average of the odd ones out', () => {
    // 12,12,12,6 → mean 10.5, median 12, mode 12. Nobody ever sends 10.5.
    const s = suggestMoveQuantity(
      [past(12, daysAgo(1)), past(6, daysAgo(4)), past(12, daysAgo(8)), past(12, daysAgo(12))],
      SOAP,
    );
    expect(s?.quantity).toBe(12);
    expect(s?.basis).toBe('usual');
  });

  it('says nothing when it has never seen this before', () => {
    expect(suggestMoveQuantity([], SOAP)).toBeNull();
  });

  it('falls back to the last amount, and admits that is all it knows', () => {
    // A single sighting is a memory, but not a habit — the copy must not overclaim.
    const s = suggestMoveQuantity([past(7, daysAgo(2))], SOAP);
    expect(s).toEqual({ quantity: 7, basis: 'last', samples: 1 });
  });

  it('falls back to the most recent when every amount is different', () => {
    const s = suggestMoveQuantity([past(5, daysAgo(1)), past(9, daysAgo(6))], SOAP);
    expect(s).toEqual({ quantity: 5, basis: 'last', samples: 2 });
  });

  it('breaks a tie toward the most recent habit', () => {
    // 4 twice and 9 twice — 4 is what they've moved to lately.
    const s = suggestMoveQuantity(
      [past(4, daysAgo(1)), past(4, daysAgo(3)), past(9, daysAgo(20)), past(9, daysAgo(25))],
      SOAP,
    );
    expect(s?.quantity).toBe(4);
    expect(s?.basis).toBe('usual');
  });

  it('remembers each destination separately — rooms have their own appetite', () => {
    const history = [
      past(12, daysAgo(1)),
      past(12, daysAgo(5)),
      past(2, daysAgo(2), { toRoomId: 'closet' }),
      past(2, daysAgo(6), { toRoomId: 'closet' }),
    ];
    expect(suggestMoveQuantity(history, SOAP)?.quantity).toBe(12);
    expect(suggestMoveQuantity(history, { productKey: 'soap', toRoomId: 'closet' })?.quantity).toBe(
      2,
    );
  });

  it('does not let one product speak for another', () => {
    const history = [
      past(12, daysAgo(1), { productKey: 'gloves' }),
      past(12, daysAgo(5), { productKey: 'gloves' }),
    ];
    expect(suggestMoveQuantity(history, SOAP)).toBeNull();
  });

  it('forgets what the facility did long ago', () => {
    // Habits change; a year-old pattern should not drive today's default.
    const stale = daysAgo(RECENT_TRANSFER_WINDOW + 10);
    expect(suggestMoveQuantity([past(99, stale), past(99, stale)], SOAP)).toBeNull();
  });

  it.each([-1, 0, 1])('enforces the recent-history boundary at offset %i ms', (offset) => {
    const at = new Date(NOW.getTime() - RECENT_TRANSFER_WINDOW * DAY_MS + offset).toISOString();
    expect(suggestMoveQuantity([past(9, at)], SOAP)).toEqual(
      offset < 0 ? null : { quantity: 9, basis: 'last', samples: 1 },
    );
  });

  it('lets a recent habit outweigh a stale one', () => {
    const s = suggestMoveQuantity(
      [
        past(3, daysAgo(1)),
        past(3, daysAgo(2)),
        past(50, daysAgo(RECENT_TRANSFER_WINDOW + 5)),
        past(50, daysAgo(RECENT_TRANSFER_WINDOW + 6)),
        past(50, daysAgo(RECENT_TRANSFER_WINDOW + 7)),
      ],
      SOAP,
    );
    expect(s?.quantity).toBe(3);
  });

  it('ignores junk quantities rather than suggesting them', () => {
    const s = suggestMoveQuantity(
      [past(0, daysAgo(1)), past(-4, daysAgo(2)), past(6, daysAgo(3))],
      SOAP,
    );
    expect(s).toEqual({ quantity: 6, basis: 'last', samples: 1 });
  });

  it('is null when the only history is junk', () => {
    expect(suggestMoveQuantity([past(0, daysAgo(1))], SOAP)).toBeNull();
  });

  it('takes a reference point so "recent" is testable and not wall-clock bound', () => {
    const s = suggestMoveQuantity([past(8, '2026-01-10T00:00:00.000Z')], SOAP, {
      now: new Date('2026-01-11T00:00:00.000Z'),
    });
    expect(s?.quantity).toBe(8);
  });
});
