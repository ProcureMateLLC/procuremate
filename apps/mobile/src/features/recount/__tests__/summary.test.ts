import type { MobileScanCommitReceipt } from '@procuremate/shared-types';

import { summarizeRecountReceipt } from '../summary';

const GLOVES = '11111111-1111-4111-8111-111111111111';
const MASKS = '11111111-1111-4111-8111-111111111112';
const UNKNOWN = '11111111-1111-4111-8111-111111111113';
const ROOM = '44444444-4444-4444-8444-444444444444';

const items = [
  { id: GLOVES, name: 'Gloves' },
  { id: MASKS, name: 'Masks' },
];

function receipt(applied: MobileScanCommitReceipt['applied'], lineCount: number) {
  return {
    commit_id: '55555555-5555-4555-8555-555555555555',
    room_id: ROOM,
    line_count: lineCount,
    applied,
    replayed: false,
  } satisfies MobileScanCommitReceipt;
}

it('reads an all-matched count as the reward it is', () => {
  expect(summarizeRecountReceipt(receipt([], 12), items)).toEqual({
    headline: 'Every line matched',
    lines: [],
  });
});

it('names each line that differed with its before, after, and signed delta', () => {
  const summary = summarizeRecountReceipt(
    receipt(
      [
        {
          inventory_item_id: GLOVES,
          change_id: '66666666-6666-4666-8666-666666666661',
          previous_quantity: 24,
          counted_quantity: 18,
        },
        {
          inventory_item_id: MASKS,
          change_id: '66666666-6666-4666-8666-666666666662',
          previous_quantity: 3,
          counted_quantity: 10,
        },
      ],
      12,
    ),
    items,
  );

  expect(summary.headline).toBe('2 of 12 differed');
  expect(summary.lines).toEqual([
    { name: 'Gloves', previous: 24, counted: 18, delta: -6 },
    { name: 'Masks', previous: 3, counted: 10, delta: 7 },
  ]);
});

it('uses the singular for one difference and a plain name for an item it cannot place', () => {
  const summary = summarizeRecountReceipt(
    receipt(
      [
        {
          inventory_item_id: UNKNOWN,
          change_id: '66666666-6666-4666-8666-666666666663',
          previous_quantity: 0,
          counted_quantity: 1,
        },
      ],
      1,
    ),
    items,
  );

  expect(summary.headline).toBe('1 of 1 differed');
  expect(summary.lines).toEqual([{ name: 'Item', previous: 0, counted: 1, delta: 1 }]);
});
