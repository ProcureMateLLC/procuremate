import { expect, it } from 'vitest';
import { planSquarePoll, advanceSquarePoll } from '../poll-plan';
const now = Date.parse('2026-10-27T12:00:00Z'),
  start = {
    version: 'square-source-v1',
    clientId: 'APP',
    authorizedAt: new Date(now).toISOString(),
    fromMs: now - 3 * 86400000,
    coverage: 'unverified',
  };
const cursor = { value: 'page-two', queryKey: 'a'.repeat(64) };
it('retains exact query windows and cursors across rotating streams without future coverage', () => {
  const p = planSquarePoll(start, ['LOC'], now),
    next = advanceSquarePoll(p, cursor);
  expect(p.window.throughMs - p.window.fromMs).toBe(86400000);
  expect(next.orders.cursor).toEqual(cursor);
  expect(next.orders.throughMs).toBe(p.window.throughMs);
  expect(next.stream).toBe('refunds');
  expect(next.coverage).toBe('unverified');
  expect(() => planSquarePoll({ ...start, fromMs: now + 1 }, ['LOC'], now)).toThrow();
  const resumed = planSquarePoll({ ...next, stream: 'orders' }, ['LOC'], now + 10000);
  expect(resumed.requestWindow).toEqual(p.requestWindow);
  expect(() => advanceSquarePoll(resumed, cursor)).toThrow('source_changed');
});
it('covers each selected location before advancing catalog pages and catches longer cursor cycles', () => {
  const p = planSquarePoll(start, ['A', 'B'], now),
    catalog = planSquarePoll({ ...p.checkpoint, stream: 'catalog' }, ['A', 'B'], now);
  const second = advanceSquarePoll(catalog, cursor);
  expect(second.catalog).toMatchObject({ locationIndex: 1, cursor: null });
  const next = advanceSquarePoll(
    planSquarePoll({ ...second, stream: 'catalog' }, ['A', 'B'], now),
    cursor,
  );
  expect(next.catalog).toMatchObject({ locationIndex: 0, cursor });
  const cycle = advanceSquarePoll(
    planSquarePoll(
      { ...next, stream: 'catalog', catalog: { ...next.catalog, locationIndex: 1 } },
      ['A', 'B'],
      now,
    ),
    { ...cursor, value: 'page-three' },
  );
  expect(() =>
    advanceSquarePoll(planSquarePoll({ ...cycle, stream: 'catalog' }, ['A', 'B'], now), cursor),
  ).toThrow('source_changed');
});
