/**
 * Real server mapper output consumed by the installed phone's strict parsers.
 * Regenerate intentionally with:
 * npm --workspace @procuremate/web exec -- vitest run lib/mobile/__tests__/review-contract-fixtures.test.ts --update
 */
import { expect, it } from 'vitest';
import {
  buildPendingInferenceReviews,
  type InferenceResultRow,
} from '@/lib/inventory/pending-inference';
import { buildMobileReviewPage, inferenceReviewToMobile } from '../review';
import { buildMobileReviewExtras } from '../review-extras';

const RESULT_ID = '11111111-1111-4111-8111-111111111111';
const UNCHECKED_RESULT_ID = '55555555-5555-4555-8555-555555555555';
const CAMERA_ID = '22222222-2222-4222-8222-222222222222';
const ITEM_ID = '33333333-3333-4333-8333-333333333333';
const ROOM_ID = '44444444-4444-4444-8444-444444444444';
const CAPTURED_AT = '2026-10-12T12:00:00.000Z';
const UNCHECKED_CAPTURED_AT = '2026-10-12T12:01:00.000Z';
const NOW = Date.parse('2026-10-12T12:05:00.000Z');

/**
 * Synthetic stored readings, shaped through the same builder as the IO loader.
 * `checked: false` stores `quantity_evidence: null`, the reader's answer when it
 * cannot count, so the card is count-unchecked (#1032).
 */
function review(
  kind: 'not_on_list' | 'unit_mismatch' | 'matched',
  {
    checked = true,
    direction = 'added',
  }: { checked?: boolean; direction?: 'added' | 'taken' } = {},
) {
  const matched = kind === 'matched';
  const capturedAt = checked ? CAPTURED_AT : UNCHECKED_CAPTURED_AT;
  const taken = direction === 'taken';
  const row: InferenceResultRow = {
    id: checked ? RESULT_ID : UNCHECKED_RESULT_ID,
    camera_id: CAMERA_ID,
    captured_at: capturedAt,
    created_at: new Date(Date.parse(capturedAt) + 5_000).toISOString(),
    thumbnail_url: null,
    thumbnail_path: null,
    camera_label: 'Supply',
    room_id: ROOM_ID,
    room_name: 'Supply',
    pending_deltas: [
      {
        source_index: 3,
        suggested_inventory_item_id: matched ? ITEM_ID : null,
        quantity: taken ? -2 : 2,
        confidence: 0.91,
        class_name: 'Blue River Hand Soap',
        unit_name: 'bottle',
      },
    ],
    summary: {
      contract: 'semantic-v1',
      event_type: 'product_change',
      review_reason: 'semantic_policy_not_accepted',
      quantity_evidence: checked
        ? {
            kind: 'individual',
            packages_moved: 2,
            units_per_package: 1,
            label_text: '',
            before: taken ? 8 : 6,
            after: taken ? 6 : 8,
          }
        : null,
      semantic: {
        product: {
          name: 'Hand Soap',
          brand: 'Blue River',
          variant: '',
          size: '',
          package_type: 'bottle',
        },
        quantity: 2,
        quantity_basis: 'package_count',
        direction,
      },
      catalog_selection: {
        contract: 'room-catalog-v1',
        snapshot_id: `sha256:${'a'.repeat(64)}`,
        status: kind === 'not_on_list' ? 'not_on_list' : 'matched',
        inventory_item_id: kind === 'not_on_list' ? null : ITEM_ID,
      },
      ...(kind !== 'not_on_list'
        ? {
            catalog_suggestion: {
              suggested_inventory_item_id: matched ? ITEM_ID : null,
              reason: matched ? 'survived' : 'unit_mismatch',
            },
          }
        : {}),
      review: { item_name: 'Blue River Hand Soap', quantity: 2, direction },
    },
  };
  const [card] = buildPendingInferenceReviews([row], NOW, [
    {
      id: row.id,
      source_room_id: row.room_id,
      captured_at: row.captured_at,
      summary: row.summary,
      pending_deltas: row.pending_deltas,
    },
  ]);
  if (!card) throw new Error('The fixture must produce a review card');
  return card;
}

it('pins real review pages, items and extras for the phone contract tests', async () => {
  const notListed = review('not_on_list');
  const matched = review('matched');
  const mismatch = review('unit_mismatch');
  const uncheckedTake = review('matched', { checked: false, direction: 'taken' });
  // The room still counts the camera's before-count: the reading is waiting.
  const listedItem = { id: ITEM_ID, name: 'Hand Soap', unit: 'bottle', quantityOnHand: 6 };
  // What both production loaders pass (`loadInferenceReviewTargets`).
  const targets = new Map([
    [
      ITEM_ID,
      { name: listedItem.name, roomId: ROOM_ID, quantityOnHand: listedItem.quantityOnHand },
    ],
  ]);
  const fixtures = {
    pages: {
      populated: buildMobileReviewPage({
        inference: [matched, uncheckedTake],
        inferenceTargets: targets,
        webcam: [],
        webcamTotal: 0,
        page: 1,
        pageSize: 20,
        total: 2,
        mayHaveMore: false,
      }),
      empty: buildMobileReviewPage({
        inference: [],
        inferenceTargets: new Map(),
        webcam: [],
        webcamTotal: 0,
        page: 1,
        pageSize: 20,
        total: 0,
        mayHaveMore: false,
      }),
    },
    items: {
      inference: inferenceReviewToMobile(matched, targets),
      uncheckedCount: inferenceReviewToMobile(uncheckedTake, targets),
    },
    extras: {
      oneTap: buildMobileReviewExtras(notListed, []),
      addedSince: buildMobileReviewExtras(notListed, [
        { ...listedItem, createdAt: '2026-10-12T12:01:00.000Z' },
      ]),
      unitSwitch: buildMobileReviewExtras(mismatch, [{ ...listedItem, unit: 'each' }]),
      countedInCases: buildMobileReviewExtras(mismatch, [{ ...listedItem, unit: 'case' }]),
      uncheckedAdd: buildMobileReviewExtras(review('not_on_list', { checked: false }), []),
      empty: buildMobileReviewExtras(matched, [listedItem]),
    },
  };

  // Keep these scenarios meaningful if a mapper starts returning a different offer.
  expect(fixtures.items.inference.changes[0]).toMatchObject({
    itemName: 'Hand Soap',
    suggestedItemId: ITEM_ID,
  });
  expect(fixtures.extras.oneTap.add).toMatchObject({ ask: 'confirm_added', shelfCount: 2 });
  expect(fixtures.extras.addedSince.question).toContain('You added Hand Soap to Supply');
  expect(fixtures.extras.addedSince.add).toMatchObject({
    primary: false,
    ask: 'count_on_shelf',
    shelfCount: null,
  });
  expect(fixtures.extras.unitSwitch.unitSwitch?.kind).toBe('count_in_package');
  expect(fixtures.extras.countedInCases.unitSwitch?.kind).toBe('counted_in_other_unit');
  expect(fixtures.extras.empty).toEqual({ question: null, add: null, unitSwitch: null });

  // #1032: a count the camera did not check reaches the phone as zero with its
  // direction, and the phone never receives the server's countUnchecked flag.
  expect(uncheckedTake.countUnchecked).toBe(true);
  expect(fixtures.items.uncheckedCount.changes).toEqual([
    expect.objectContaining({
      suggestedItemId: ITEM_ID,
      quantity: 0,
      direction: 'remove',
      confidence: 0,
      willApply: false,
    }),
  ]);
  expect(fixtures.pages.populated.items).toContainEqual(fixtures.items.uncheckedCount);
  expect(fixtures.extras.uncheckedAdd.add).toMatchObject({
    primary: true,
    ask: 'count_on_shelf',
    shelfCount: null,
  });
  expect(JSON.stringify(fixtures)).not.toContain('countUnchecked');

  await expect(`${JSON.stringify(fixtures, null, 2)}\n`).toMatchFileSnapshot(
    '../../../../mobile/src/lib/api/__tests__/fixtures/review-contract.json',
  );
});
