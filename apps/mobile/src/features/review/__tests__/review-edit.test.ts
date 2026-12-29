import {
  ids,
  questionReviewItem,
  reviewItem,
  webcamReviewItem,
} from '../../../test/tracking-fixtures';
import { buildReviewDecision } from '../review-edit';

it('requires every unresolved sibling before confirming a camera record', () => {
  expect(
    buildReviewDecision(
      {
        ...reviewItem,
        changes: [
          ...reviewItem.changes,
          ...questionReviewItem.changes.map((change) => ({ ...change, changeIndex: 1 })),
        ],
      },
      {},
    ),
  ).toBeNull();
});

it('preserves immutable source indices for untouched lines and marks corrections as reviewer supplied', () => {
  const item = {
    ...reviewItem,
    changes: [reviewItem.changes[0]!, { ...reviewItem.changes[0]!, changeIndex: 1 }],
  };
  expect(
    buildReviewDecision(item, { 1: { itemId: ids.canonical, quantity: 4, direction: 'remove' } }),
  ).toEqual({
    action: 'approve_items',
    items: [
      { source_index: 0, inventory_item_id: ids.item, quantity: -2 },
      { source_index: null, inventory_item_id: ids.canonical, quantity: -4 },
    ],
  });
});

it('does not invent a quantity for an unidentified object', () => {
  expect(
    buildReviewDecision(questionReviewItem, {
      0: { itemId: ids.item, quantity: null, direction: 'add' },
    }),
  ).toBeNull();
  expect(
    buildReviewDecision(questionReviewItem, {
      0: { itemId: ids.item, quantity: 0, direction: 'add' },
    }),
  ).toBeNull();
});

it('requires a count for a known product and preserves its source when the reviewer supplies it', () => {
  const unchecked = {
    ...reviewItem,
    changes: [
      {
        ...reviewItem.changes[0]!,
        changeIndex: 7,
        inventoryItemId: null,
        suggestedItemId: ids.item,
        quantity: 0,
        confidence: 0,
        willApply: false,
      },
    ],
  };

  expect(buildReviewDecision(unchecked, {})).toBeNull();
  expect(
    buildReviewDecision(unchecked, {
      7: { itemId: ids.item, quantity: 2, direction: 'remove' },
    }),
  ).toEqual({
    action: 'approve_items',
    items: [{ source_index: 7, inventory_item_id: ids.item, quantity: -2 }],
  });
});

it('uses the webcam whole-record contract for corrected quantities', () => {
  expect(
    buildReviewDecision(webcamReviewItem, {
      0: { itemId: ids.item, quantity: 5, direction: 'add' },
    }),
  ).toEqual({
    action: 'approve',
    detections: [
      { inventory_item_id: ids.item, quantity: 5, confidence: 0.91, user_confirmed: true },
    ],
  });
});
