import { describe, expect, it } from 'vitest';
import {
  LOW_STOCK_REPEAT_GAP_MS,
  parseLowStockState,
  planLowStockNotice,
  type ExistingLowStockRow,
} from '../low-stock-plan';

const NOW = '2026-10-23T15:00:00.000Z';
const TODAY = '2026-10-23';
const hoursAgo = (h: number) => new Date(Date.parse(NOW) - h * 3_600_000).toISOString();
const row = (
  id: string,
  userId: string,
  createdAt = '2026-10-23T10:00:00Z',
): ExistingLowStockRow => ({ id, userId, createdAt });

describe('planLowStockNotice', () => {
  it('re-keys every row when a product goes short, so the Desktop banners it', () => {
    const plan = planLowStockNotice({
      currentKeys: ['name:listerine', 'name:soap'],
      previous: { keys: ['name:soap'], emailed: {}, bannered: {} },
      existing: [row('r1', 'u1'), row('r2', 'u2')],
      audience: ['u1', 'u2'],
      now: NOW,
    });
    expect(plan.newKeys).toEqual(['name:listerine']);
    expect(plan.banner).toBe(true);
    expect(plan.reissue).toEqual([
      { id: 'r1', userId: 'u1' },
      { id: 'r2', userId: 'u2' },
    ]);
    expect(plan.update).toEqual([]);
    expect(plan.emailKeys).toEqual(['name:listerine']);
    expect(plan.nextState).toEqual({
      keys: ['name:listerine', 'name:soap'],
      emailed: { 'name:listerine': NOW },
      bannered: { 'name:listerine': NOW },
    });
  });

  it('rewrites in place, with no banner and no email, when the set stays or shrinks', () => {
    for (const currentKeys of [['name:soap', 'name:tea'], ['name:soap']]) {
      const plan = planLowStockNotice({
        currentKeys,
        previous: { keys: ['name:soap', 'name:tea'], emailed: {}, bannered: {} },
        existing: [row('r1', 'u1')],
        audience: ['u1'],
        now: NOW,
      });
      expect(plan.banner).toBe(false);
      expect(plan.reissue).toEqual([]);
      expect(plan.update).toEqual([{ id: 'r1', userId: 'u1' }]);
      expect(plan.emailKeys).toEqual([]);
    }
  });

  it('deletes every row once nothing is short, and keeps today’s marks', () => {
    const plan = planLowStockNotice({
      currentKeys: [],
      previous: {
        keys: ['name:soap'],
        emailed: { 'name:soap': TODAY, 'name:old': '2026-10-22' },
        bannered: { 'name:soap': hoursAgo(1), 'name:old': hoursAgo(30) },
      },
      existing: [row('r1', 'u1'), row('r2', 'u2')],
      audience: ['u1', 'u2'],
      now: NOW,
    });
    expect(plan.remove).toEqual(['r1', 'r2']);
    expect(plan.insert).toEqual([]);
    expect(plan.nextState).toEqual({
      keys: [],
      emailed: { 'name:soap': TODAY },
      bannered: { 'name:soap': hoursAgo(1) },
    });
  });

  it('does not banner a product that dips, recovers and dips again the same day', () => {
    const plan = planLowStockNotice({
      currentKeys: ['name:soap'],
      previous: {
        keys: [],
        emailed: { 'name:soap': TODAY },
        bannered: { 'name:soap': hoursAgo(2) },
      },
      existing: [],
      audience: ['u1'],
      now: NOW,
    });
    expect(plan.newKeys).toEqual(['name:soap']);
    expect(plan.banner).toBe(false);
    // The row comes back, written read, so the Desktop does not banner it again.
    expect(plan.insert).toEqual(['u1']);
    expect(plan.emailKeys).toEqual([]);
    expect(plan.nextState.bannered).toEqual({ 'name:soap': hoursAgo(2) });
  });

  it('never banners or emails one product twice within the hour, even across midnight', () => {
    const justAfterMidnight = '2026-10-24T00:10:00.000Z';
    const lastNight = '2026-10-23T23:40:00.000Z';
    const plan = planLowStockNotice({
      currentKeys: ['name:gauze', 'name:soap'],
      previous: {
        keys: [],
        emailed: { 'name:soap': lastNight },
        bannered: { 'name:soap': lastNight },
      },
      existing: [row('r1', 'u1')],
      audience: ['u1'],
      now: justAfterMidnight,
    });
    // The limit is per product: soap is held back, gauze is news.
    expect(plan.banner).toBe(true);
    expect(plan.emailKeys).toEqual(['name:gauze']);
    expect(plan.nextState.bannered).toEqual({
      'name:soap': lastNight,
      'name:gauze': justAfterMidnight,
    });
    // An hour after soap's banner, the new day's limit lets it through.
    const later = planLowStockNotice({
      currentKeys: ['name:soap'],
      previous: {
        keys: [],
        emailed: { 'name:soap': lastNight },
        bannered: { 'name:soap': lastNight },
      },
      existing: [],
      audience: ['u1'],
      now: new Date(Date.parse(lastNight) + LOW_STOCK_REPEAT_GAP_MS).toISOString(),
    });
    expect(later.banner).toBe(true);
    expect(later.emailKeys).toEqual(['name:soap']);
  });

  it('banners a shortage that comes back the next morning, even under 12 hours later', () => {
    const morning = '2026-10-24T07:30:00.000Z';
    const plan = planLowStockNotice({
      currentKeys: ['name:soap'],
      previous: {
        keys: [],
        emailed: { 'name:soap': TODAY },
        // Bannered late last evening, as the old timestamp marks were saved.
        bannered: { 'name:soap': '2026-10-23T22:45:00.000Z' },
      },
      existing: [row('r1', 'u1')],
      audience: ['u1'],
      now: morning,
    });
    expect(plan.banner).toBe(true);
    expect(plan.reissue).toEqual([{ id: 'r1', userId: 'u1' }]);
    expect(plan.emailKeys).toEqual(['name:soap']);
    expect(plan.nextState.bannered).toEqual({ 'name:soap': morning });
    expect(plan.nextState.emailed).toEqual({ 'name:soap': morning });
  });

  it('banners when any newly short product has not been bannered today', () => {
    const plan = planLowStockNotice({
      currentKeys: ['name:gauze', 'name:soap'],
      previous: { keys: [], emailed: {}, bannered: { 'name:soap': hoursAgo(1) } },
      existing: [],
      audience: ['u1'],
      now: NOW,
    });
    expect(plan.banner).toBe(true);
    expect(plan.nextState.bannered).toEqual({ 'name:soap': hoursAgo(1), 'name:gauze': NOW });
  });

  it('emails again on a new day', () => {
    const plan = planLowStockNotice({
      currentKeys: ['name:soap'],
      previous: { keys: [], emailed: { 'name:soap': '2026-10-22' }, bannered: {} },
      existing: [],
      audience: ['u1'],
      now: NOW,
    });
    expect(plan.emailKeys).toEqual(['name:soap']);
    expect(plan.nextState.emailed).toEqual({ 'name:soap': NOW });
  });

  it('gives a row to someone without one, and removes rows outside the audience', () => {
    const plan = planLowStockNotice({
      currentKeys: ['name:soap'],
      previous: { keys: ['name:soap'], emailed: {}, bannered: {} },
      existing: [row('r1', 'u1'), row('gone', 'removed-user')],
      audience: ['u1', 'u2'],
      now: NOW,
    });
    expect(plan.insert).toEqual(['u2']);
    expect(plan.remove).toEqual(['gone']);
    expect(plan.update).toEqual([{ id: 'r1', userId: 'u1' }]);
  });

  it('keeps each person’s newest row and removes duplicates', () => {
    const plan = planLowStockNotice({
      currentKeys: ['name:soap'],
      previous: { keys: ['name:soap'], emailed: {}, bannered: {} },
      existing: [
        row('old', 'u1', '2026-10-22T10:00:00Z'),
        row('new', 'u1', '2026-10-23T10:00:00Z'),
      ],
      audience: ['u1'],
      now: NOW,
    });
    expect(plan.update).toEqual([{ id: 'new', userId: 'u1' }]);
    expect(plan.remove).toEqual(['old']);
  });

  it('treats the old daily rows as already told on the first refresh, so nothing re-banners', () => {
    const plan = planLowStockNotice({
      currentKeys: ['name:soap'],
      previous: null,
      existing: [row('legacy', 'u1')],
      audience: ['u1'],
      now: NOW,
    });
    expect(plan.newKeys).toEqual([]);
    expect(plan.banner).toBe(false);
    expect(plan.update).toEqual([{ id: 'legacy', userId: 'u1' }]);
    expect(plan.emailKeys).toEqual([]);
    expect(plan.nextState.keys).toEqual(['name:soap']);
  });

  it('treats a first shortage with no rows and no state as news', () => {
    const plan = planLowStockNotice({
      currentKeys: ['name:soap'],
      previous: null,
      existing: [],
      audience: ['u1'],
      now: NOW,
    });
    expect(plan.newKeys).toEqual(['name:soap']);
    expect(plan.banner).toBe(true);
    expect(plan.insert).toEqual(['u1']);
    expect(plan.emailKeys).toEqual(['name:soap']);
  });
});

describe('parseLowStockState', () => {
  it('reads a saved state, defaults missing banner marks, and rejects anything else', () => {
    expect(parseLowStockState({ keys: ['a'], emailed: { a: TODAY } })).toEqual({
      keys: ['a'],
      emailed: { a: TODAY },
      bannered: {},
    });
    expect(parseLowStockState(null)).toBeNull();
    expect(parseLowStockState({ keys: 'a' })).toBeNull();
  });
});
