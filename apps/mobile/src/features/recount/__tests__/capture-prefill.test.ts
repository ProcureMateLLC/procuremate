import type { ScanReviewItem } from '../../scan/presentation';
import { ignoredCaptureNote, prefillFromCapture } from '../capture-prefill';
import type { RecountLine } from '../room-lines';

const GLOVES = '11111111-1111-4111-8111-111111111111';
const MASKS = '11111111-1111-4111-8111-111111111112';
const ELSEWHERE = '11111111-1111-4111-8111-111111111199';

const lines: readonly RecountLine[] = [
  { id: GLOVES, name: 'Gloves', quantityOnHand: 4 },
  { id: MASKS, name: 'Masks', quantityOnHand: 9 },
];

function item(overrides: Partial<ScanReviewItem>): ScanReviewItem {
  return {
    key: `0:${overrides.name ?? 'Item'}`,
    name: 'Item',
    quantity: 1,
    unit: 'each',
    countConfidence: 'high',
    suggestion: null,
    codes: [],
    ...overrides,
  };
}

it('prefills only the lines the camera matched to items in this room', () => {
  const result = prefillFromCapture(lines, [
    item({
      name: 'Gloves',
      quantity: 7,
      suggestion: { id: GLOVES, name: 'Gloves', score: 1, via: 'code' },
    }),
    item({ name: 'Bandages', quantity: 2, suggestion: null }),
    item({
      name: 'Tape',
      quantity: 3,
      suggestion: { id: ELSEWHERE, name: 'Tape', score: 1, via: 'name' },
    }),
  ]);

  expect(result.counts).toEqual({ [GLOVES]: 7 });
  expect(result.ignored).toBe(2);
});

it('leaves a matched line alone when the camera could not establish a count', () => {
  const result = prefillFromCapture(lines, [
    item({
      name: 'Masks',
      quantity: null,
      suggestion: { id: MASKS, name: 'Masks', score: 1, via: 'alias' },
    }),
  ]);

  expect(result.counts).toEqual({});
  // The item IS on this room's list — it is simply not prefilled, not "not here".
  expect(result.ignored).toBe(0);
});

it('reads as nothing to say when every line landed, and as plain English otherwise', () => {
  expect(ignoredCaptureNote(0)).toBeNull();
  expect(ignoredCaptureNote(1)).toBe("1 item the camera saw is not in this room's list.");
  expect(ignoredCaptureNote(2)).toBe("2 items the camera saw are not in this room's list.");
});
