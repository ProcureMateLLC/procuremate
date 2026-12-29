import type { MobileScanCommitReceipt } from '@procuremate/shared-types';

import { RECOUNT_MAX_LINES, mergeRecountReceipts, planRecountCommits } from '../commit-plan';

const ROOM = '44444444-4444-4444-8444-444444444444';

function line(index: number) {
  const suffix = String(index).padStart(12, '0');
  return { inventory_item_id: `11111111-1111-4111-8111-${suffix}`, counted_quantity: index };
}

function receipt(overrides: Partial<MobileScanCommitReceipt>): MobileScanCommitReceipt {
  return {
    commit_id: '55555555-5555-4555-8555-555555555555',
    room_id: ROOM,
    line_count: 0,
    applied: [],
    replayed: false,
    ...overrides,
  };
}

it('sends a room that fits in one request under the bare room key', () => {
  const lines = [line(1), line(2)];
  expect(planRecountCommits(lines, 'recount-abc')).toEqual([
    { idempotencyKey: 'recount-abc', lines },
  ]);
});

it('mirrors the server cap and splits a larger room into numbered chunks under the same key', () => {
  expect(RECOUNT_MAX_LINES).toBe(100);
  const lines = Array.from({ length: 205 }, (_, index) => line(index + 1));

  const plan = planRecountCommits(lines, 'recount-abc');

  expect(plan.map((chunk) => chunk.idempotencyKey)).toEqual([
    'recount-abc:0',
    'recount-abc:1',
    'recount-abc:2',
  ]);
  expect(plan.map((chunk) => chunk.lines.length)).toEqual([100, 100, 5]);
  expect(plan.flatMap((chunk) => chunk.lines)).toEqual(lines);
});

it('sends nothing for an empty room rather than a request the server would refuse', () => {
  expect(planRecountCommits([], 'recount-abc')).toEqual([]);
});

it('merges chunk receipts into one room receipt', () => {
  const merged = mergeRecountReceipts([
    receipt({
      line_count: 100,
      applied: [
        {
          inventory_item_id: line(1).inventory_item_id,
          change_id: '66666666-6666-4666-8666-666666666661',
          previous_quantity: 4,
          counted_quantity: 1,
        },
      ],
      replayed: true,
    }),
    receipt({ commit_id: '55555555-5555-4555-8555-555555555556', line_count: 5 }),
  ]);

  expect(merged.room_id).toBe(ROOM);
  expect(merged.line_count).toBe(105);
  expect(merged.applied).toHaveLength(1);
  // The first chunk replayed an earlier attempt but the second was written
  // fresh, so the room as a whole was NOT a replay.
  expect(merged.replayed).toBe(false);
  expect(merged.commit_id).toBe('55555555-5555-4555-8555-555555555555');
});
