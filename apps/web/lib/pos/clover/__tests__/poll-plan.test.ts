import { describe, expect, it } from 'vitest';
import { advanceCloverPoll, planCloverPoll } from '../poll-plan';

const now = 1793127600000;
const legacy = {
  version: 'clover-source-v1',
  clientId: 'CLIENT',
  fromMs: now - 30 * 86400000,
  throughMs: null,
  offset: 0,
  coverage: 'unverified',
};
describe('Clover durable read scheduling', () => {
  it('retains an in-flight legacy page and rotates refunds/catalog without losing order progress', () => {
    const first = planCloverPoll(
      { ...legacy, offset: 100, throughMs: legacy.fromMs + 86400000 },
      30,
      now,
    );
    expect(first.window.offset).toBe(100);
    const next = advanceCloverPoll(first, 200);
    expect(next.orders.offset).toBe(200);
    expect(next.stream).toBe('refunds');
    expect(next.refunds.fromMs).toBe(legacy.fromMs);
    const catalog = advanceCloverPoll(planCloverPoll(next, 30, now), null);
    expect(catalog.stream).toBe('catalog');
    const order = advanceCloverPoll(planCloverPoll(catalog, 30, now), 100);
    expect(order.stream).toBe('orders');
    expect(order.catalog.offset).toBe(100);
    expect(planCloverPoll(order, 30, now).window.offset).toBe(200);
  });
  it('finishes all streams before slowing polling and preserves a stable catalog scan across pages', () => {
    const first = planCloverPoll({ ...legacy, fromMs: now }, 0, now);
    const refunds = advanceCloverPoll(first, null);
    expect(refunds.hasMore).toBe(true);
    const catalog = advanceCloverPoll(planCloverPoll(refunds, 0, now), null);
    const done = advanceCloverPoll(planCloverPoll(catalog, 0, now), null);
    expect(done.hasMore).toBe(false);
    expect(done.coverage).toBe('unverified');
    expect(done.catalog.scanAt).toBeNull();
    expect(planCloverPoll({ ...done, stream: 'catalog' }, 0, now + 1000).catalog.scanAt).toBe(
      now + 1000,
    );
  });
  it('rejects future clocks/checkpoints and never broadens a page beyond one day', () => {
    expect(() => planCloverPoll({ ...legacy, fromMs: now + 1 }, 0, now)).toThrow();
    expect(() =>
      planCloverPoll({ ...legacy, throughMs: legacy.fromMs + 86400001 }, 30, now),
    ).toThrow();
    const p = planCloverPoll(legacy, 30, now);
    expect(p.window.throughMs - p.window.fromMs).toBe(86400000);
    expect(() => advanceCloverPoll(p, 50)).toThrow();
  });
});
