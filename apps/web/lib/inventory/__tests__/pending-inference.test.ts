import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MAX_INFERENCE_DELTA_QUANTITY } from '@/lib/agent/limits';
import {
  ADD_NAME_MAX,
  addedSinceQuestion,
  ONE_TAP_SETTLE_MS,
  addFromReadingOffer,
  addNamePrefill,
  buildPendingInferenceReviews,
  cameraCountUnchecked,
  cameraLabelOf,
  countUncheckedQuestion,
  countsInOtherPackage,
  describeCameraReading,
  describePackaging,
  displayOf,
  holdFor,
  itemAddedAfterReading,
  notOnListQuestion,
  oneTapHeldBack,
  predatesStartingStock,
  STAMPS_WITH_LIVE_ROW,
  rankItemsByCameraLabel,
  readingItemIds,
  reviewIssuesWithHolds,
  shelfCountDiffers,
  unitAdvice,
  type InferenceResultRow,
  type UndecidedReading,
} from '../pending-inference';
import { PREDATES_STARTING_STOCK } from '@/lib/review/guidance';

function row(overrides: Partial<InferenceResultRow> = {}): InferenceResultRow {
  return {
    id: 'res-1',
    camera_id: 'camera-1',
    captured_at: '2026-07-30T12:00:00.000Z',
    thumbnail_url: 'https://storage.example/sign/snapshots/org/o1/camera-1/1.jpg?token=t',
    thumbnail_path: 'org/o1/camera-1/1.jpg',
    camera_label: 'Supply shelf',
    room_id: 'room-1',
    room_name: 'Supply room',
    pending_deltas: [],
    ...overrides,
  };
}

const CHECKED_QUANTITY = {
  kind: 'individual',
  packages_moved: 1,
  units_per_package: 1,
  label_text: '',
  before: null,
  after: null,
};

describe('cameraCountUnchecked', () => {
  const semantic = { contract: 'semantic-v1', semantic: { product: { name: 'Soap' } } };

  it.each([
    ['checked semantic reading', { ...semantic, quantity_evidence: CHECKED_QUANTITY }, false],
    ['legacy semantic reading', semantic, true],
    ['null evidence', { ...semantic, quantity_evidence: null }, true],
    ['invalid evidence', { ...semantic, quantity_evidence: { packages_moved: 1 } }, true],
    [
      'extra evidence fields',
      { ...semantic, quantity_evidence: { ...CHECKED_QUANTITY, guessed: true } },
      true,
    ],
    ['text reading', { ...semantic, contract: 'text-v1' }, false],
    ['imagery-era reading', { event_type: 'product_change' }, false],
    [
      'unidentified semantic reading',
      { contract: 'semantic-v1', semantic: { product: null } },
      false,
    ],
    ['malformed product', { contract: 'semantic-v1', semantic: { product: [] } }, false],
    ['missing semantic facts', { contract: 'semantic-v1' }, false],
    ['null summary', null, false],
    ['array summary', [], false],
  ])('classifies %s', (_name, summary, unchecked) => {
    expect(cameraCountUnchecked(summary)).toBe(unchecked);
    const [review] = buildPendingInferenceReviews([
      row({ summary, pending_deltas: [{ class_name: 'Soap', quantity: -1 }] }),
    ]);
    expect(review?.countUnchecked).toBe(unchecked);
  });
});

describe('countUncheckedQuestion', () => {
  const review = (quantity = -1) =>
    buildPendingInferenceReviews([
      row({
        summary: {
          contract: 'semantic-v1',
          review_reason: 'semantic_policy_not_accepted',
          semantic: { product: { name: 'Soap' } },
        },
        pending_deltas: [{ class_name: 'Soap', quantity }],
      }),
    ])[0]!;

  it.each([
    [-1, 'taken'],
    [1, 'put back'],
  ])('asks for a count using the signed direction %s', (quantity, direction) => {
    expect(countUncheckedQuestion(review(quantity))).toBe(
      `The camera saw Soap ${direction} but could not count them. Check the shelf and set how many before you confirm.`,
    );
  });

  it('preserves blocking guidance and does not ask about checked or multi-change readings', () => {
    const unchecked = review();
    expect(countUncheckedQuestion({ ...unchecked, countUnchecked: false })).toBeNull();
    expect(countUncheckedQuestion({ ...unchecked, deltas: [] })).toBeNull();
    expect(
      countUncheckedQuestion({
        ...unchecked,
        deltas: [unchecked.deltas[0]!, unchecked.deltas[0]!],
      }),
    ).toBeNull();
    expect(
      countUncheckedQuestion({
        ...unchecked,
        guidance: {
          message: 'Check setup',
          action: 'Check',
          href: '/camera',
          blocksApproval: true,
        },
      }),
    ).toBeNull();
  });
});

describe('buildPendingInferenceReviews', () => {
  it('preserves measured shelf counts and drink-pack contents after the database shapes a suggestion', () => {
    const evidence = {
      kind: 'beverage_pack',
      packages_moved: 1,
      units_per_package: 6,
      label_text: '6 bottles',
      before: 0,
      after: 6,
    };
    const [review] = buildPendingInferenceReviews([
      row({
        summary: { contract: 'semantic-v1', quantity_evidence: evidence },
        pending_deltas: [
          { inventory_item_id: 'item-1', class_name: 'Water', quantity: 6, unit_name: 'bottle' },
        ],
      }),
    ]);
    expect(review?.quantityEvidence).toEqual(evidence);
    expect(review?.deltas[0]?.packaging).toBe('1 pack = 6 bottles');
    expect(review?.deltas[0]?.signedQuantity).toBe(6);
  });
  it('refuses a row without its evidence image instead of rendering a blank card', () => {
    // No photo, no review item (PM-457): a reviewer must never be asked to
    // approve a change they cannot see. Both halves are required — the durable
    // path (evidence exists) and the minted URL (evidence renders up front).
    const reviewableDeltas = [
      { inventory_item_id: 'item-1', class_name: 'Bottled Water', quantity: -3, confidence: 0.82 },
    ];
    expect(
      buildPendingInferenceReviews([
        row({ thumbnail_path: null, pending_deltas: reviewableDeltas }),
      ]),
    ).toHaveLength(0);
    expect(
      buildPendingInferenceReviews([
        row({ thumbnail_url: null, pending_deltas: reviewableDeltas }),
      ]),
    ).toHaveLength(0);
    // An action-unknown card needs its photo just as much as a delta card.
    expect(
      buildPendingInferenceReviews([
        row({
          thumbnail_path: null,
          thumbnail_url: null,
          summary: { event_type: 'unresolved_activity', display_text: 'Something moved' },
          pending_deltas: [{ quantity: 0, confidence: 0 }],
        }),
      ]),
    ).toHaveLength(0);
    expect(buildPendingInferenceReviews([row({ pending_deltas: reviewableDeltas })])).toHaveLength(
      1,
    );
  });

  it('shapes a matched delta into a review card', () => {
    const [review] = buildPendingInferenceReviews([
      row({
        pending_deltas: [
          {
            inventory_item_id: 'item-1',
            class_name: 'Bottled Water',
            quantity: -3,
            confidence: 0.82,
            inventory_delta_direction: 'remove',
            matched: true,
            match_score: 0.91,
            match_ambiguous: false,
          },
        ],
      }),
    ]);

    expect(review?.resultId).toBe('res-1');
    expect(review).toMatchObject({
      cameraId: 'camera-1',
      cameraLabel: 'Supply shelf',
      roomId: 'room-1',
      roomName: 'Supply room',
    });
    expect(review?.deltas).toHaveLength(1);
    expect(review?.deltas[0]).toMatchObject({
      inventoryItemId: 'item-1',
      suggestedInventoryItemId: null,
      label: 'Bottled Water',
      signedQuantity: -3,
      confidence: 0.82,
      matchScore: 0.91,
      ambiguous: false,
      needsItemChoice: false,
    });
  });

  it('preserves the stored sign exactly, and renders it as a magnitude', () => {
    // The DB stores a signed quantity; the UI renders "Remove 3", never "-3".
    // The sign itself must survive untouched — it is what every writer applies.
    const [review] = buildPendingInferenceReviews([
      row({ pending_deltas: [{ quantity: -3, confidence: 0.5, class_name: 'Gloves' }] }),
    ]);
    const delta = review!.deltas[0]!;
    expect(delta.signedQuantity).toBe(-3);
    expect(displayOf(delta)).toEqual({ direction: 'remove', magnitude: 3 });
  });

  it('renders a positive quantity as an add', () => {
    const [review] = buildPendingInferenceReviews([
      row({ pending_deltas: [{ quantity: 5, confidence: 0.5, class_name: 'Masks' }] }),
    ]);
    expect(displayOf(review!.deltas[0]!)).toEqual({ direction: 'add', magnitude: 5 });
  });

  it('follows the SIGN when the stated direction disagrees, and flags the conflict', () => {
    // This test previously asserted the OPPOSITE and encoded a real bug: the UI
    // displayed and re-signed from inventory_delta_direction, while every writer
    // — apply_inference_result at ingest, approve_inference_result_items at review —
    // applies the stored sign. A +5 row labelled "remove" could therefore be
    // applied as +5 or -5 depending on which approve path ran.
    const [review] = buildPendingInferenceReviews([
      row({
        pending_deltas: [
          {
            quantity: 5,
            confidence: 0.5,
            class_name: 'Masks',
            inventory_delta_direction: 'remove',
          },
        ],
      }),
    ]);
    const delta = review!.deltas[0]!;
    expect(delta.signedQuantity).toBe(5);
    expect(displayOf(delta).direction).toBe('add');
    expect(delta.directionConflict).toBe(true);
  });

  it('reports no conflict when the sign and the stated direction agree', () => {
    const [review] = buildPendingInferenceReviews([
      row({
        pending_deltas: [
          {
            quantity: -2,
            confidence: 0.5,
            class_name: 'Masks',
            inventory_delta_direction: 'remove',
          },
        ],
      }),
    ]);
    expect(review?.deltas[0]?.directionConflict).toBe(false);
  });

  it('flags an unmatched delta as needing the reviewer to pick an item', () => {
    const [review] = buildPendingInferenceReviews([
      row({
        pending_deltas: [
          { inventory_item_id: null, class_name: 'Mystery Box', quantity: 2, confidence: 0.4 },
        ],
      }),
    ]);
    expect(review?.deltas[0]).toMatchObject({
      inventoryItemId: null,
      needsItemChoice: true,
    });
  });

  it('keeps the confidence gate suggestion for a one-click item match', () => {
    const [review] = buildPendingInferenceReviews([
      row({
        pending_deltas: [
          {
            inventory_item_id: null,
            suggested_inventory_item_id: 'item-best',
            class_name: 'Gloves',
            quantity: -1,
            confidence: 0.74,
          },
        ],
      }),
    ]);
    expect(review?.deltas[0]).toMatchObject({
      inventoryItemId: null,
      suggestedInventoryItemId: 'item-best',
      needsItemChoice: true,
    });
  });

  it('flags an AMBIGUOUS match as needing a choice even though it matched', () => {
    // 0093 sets matched=true but withholds inventory_item_id when ambiguous.
    // Treating that as resolved would apply stock to the wrong product.
    const [review] = buildPendingInferenceReviews([
      row({
        pending_deltas: [
          {
            inventory_item_id: null,
            class_name: 'Gloves',
            quantity: 1,
            confidence: 0.9,
            matched: true,
            match_score: 0.71,
            match_ambiguous: true,
          },
        ],
      }),
    ]);
    expect(review?.deltas[0]?.needsItemChoice).toBe(true);
    expect(review?.deltas[0]?.ambiguous).toBe(true);
  });

  it('falls back to a readable label when class_name is missing', () => {
    const [review] = buildPendingInferenceReviews([
      row({ pending_deltas: [{ quantity: 1, confidence: 0.5 }] }),
    ]);
    expect(review?.deltas[0]?.label).toBe('Unidentified item');
  });

  it('keeps empty results visible and blocks approval instead of silently discarding them', () => {
    const reviews = buildPendingInferenceReviews([
      row({ id: 'a', pending_deltas: [] }),
      row({ id: 'b', pending_deltas: null }),
    ]);
    expect(reviews).toHaveLength(2);
    expect(reviews.every((review) => review.issues.length > 0)).toBe(true);
  });

  it('makes a missing capture room visibly reject-only', () => {
    const [review] = buildPendingInferenceReviews([
      row({
        room_id: null,
        room_name: null,
        pending_deltas: [{ quantity: -1, confidence: 0.8, class_name: 'Water' }],
      }),
    ]);

    expect(review?.issues).toEqual([expect.stringMatching(/room.*no longer available/i)]);
    expect(review?.deltas).toHaveLength(1);
  });

  it('keeps a zero-quantity result visibly actionable but not approvable', () => {
    const reviews = buildPendingInferenceReviews([
      row({ pending_deltas: [{ quantity: 0, confidence: 0.9, class_name: 'Noise' }] }),
    ]);
    expect(reviews[0]).toMatchObject({ deltas: [], issues: [expect.stringMatching(/zero/i)] });
    expect(reviews[0]?.activityNote).toBeNull();
  });

  it('drops legacy count-unchanged checks instead of asking a person to dismiss them', () => {
    const reviews = buildPendingInferenceReviews([
      row({
        pending_deltas: [
          { quantity: 0, confidence: 0, class_name: 'Gloves', inventory_delta_direction: 'none' },
        ],
        summary: {
          event_type: 'ambiguous_activity',
          display_text: 'shelf touched, Gloves count unchanged — possible pick from a stacked row',
        },
      }),
    ]);
    expect(reviews).toEqual([]);
  });

  it('drops a shelf change that matched nothing in the catalog instead of asking a person to place it', () => {
    const reviews = buildPendingInferenceReviews([
      row({
        summary: { event_type: 'shelf_change', display_text: '1 bed added' },
        pending_deltas: [{ class_name: 'bed', quantity: 1, confidence: 0.49 }],
      }),
      // A weak candidate is still a decision: the reviewer confirms or changes it.
      row({
        id: 'res-2',
        summary: { event_type: 'shelf_change', display_text: '1 Gloves removed' },
        pending_deltas: [
          { class_name: 'Gloves', quantity: -1, confidence: 0.6, suggested_inventory_item_id: 'g' },
        ],
      }),
    ]);
    expect(reviews.map((review) => review.resultId)).toEqual(['res-2']);
  });

  it('surfaces a genuine action-unknown observation as one decision', () => {
    const [review] = buildPendingInferenceReviews([
      row({
        pending_deltas: [
          { quantity: 0, confidence: 0, class_name: 'Gloves', inventory_delta_direction: 'none' },
        ],
        summary: {
          event_type: 'unresolved_activity',
          display_text: 'The shelf was obstructed, so the change could not be verified.',
        },
      }),
    ]);
    expect(review?.activityNote).toBe(
      'The shelf was obstructed, so the change could not be verified.',
    );
    expect(review?.deltas).toEqual([]);
    expect(review?.issues).toEqual([]);
  });

  it('keeps structured text-only item/direction facts separate from the zero sentinel', () => {
    const [review] = buildPendingInferenceReviews([
      row({
        thumbnail_url: null,
        thumbnail_path: null,
        pending_deltas: [{ quantity: 0, confidence: 0, inventory_delta_direction: 'none' }],
        summary: {
          event_type: 'unresolved_activity',
          contract: 'text-v1',
          display_text: 'The camera recognized Gauze but could not tell which way it moved.',
          review: { item_name: 'Gauze', quantity: 2, direction: null },
        },
      }),
    ]);

    expect(review?.deltas).toEqual([]);
    expect(review?.reviewContext).toEqual({
      contract: 'text-v1',
      itemName: 'Gauze',
      quantity: 2,
      direction: null,
    });
  });

  it('treats an older text-v1 row without review metadata as both dimensions unknown', () => {
    const [review] = buildPendingInferenceReviews([
      row({
        thumbnail_url: null,
        thumbnail_path: null,
        pending_deltas: [{ quantity: 0, confidence: 0, inventory_delta_direction: 'none' }],
        summary: {
          event_type: 'unresolved_activity',
          contract: 'text-v1',
          display_text: 'Someone took something from this shelf.',
        },
      }),
    ]);

    expect(review?.reviewContext).toEqual({
      contract: 'text-v1',
      itemName: null,
      quantity: 1,
      direction: null,
    });
  });

  it('preserves the measured quantity on unresolved semantic product events', () => {
    const [review] = buildPendingInferenceReviews([
      row({
        thumbnail_url: null,
        thumbnail_path: null,
        pending_deltas: [
          { quantity: 3, class_name: 'Acme Rice 1 kg', quantity_basis: 'package_count' },
        ],
        summary: {
          contract: 'semantic-v1',
          event_type: 'product_change',
          review: { item_name: 'Acme Rice 1 kg', quantity: 3, direction: 'added' },
        },
      }),
    ]);
    expect(review?.reviewContext).toEqual({
      contract: 'semantic-v1',
      itemName: 'Acme Rice 1 kg',
      quantity: 3,
      direction: 'add',
    });
    expect(review?.deltas[0]?.signedQuantity).toBe(3);
    expect(review?.deltas[0]?.confidence).toBe(0);
  });

  it("carries the room-list choice and the camera's own label for a catalog reading", () => {
    const semantic = (catalogStatus: unknown) =>
      row({
        thumbnail_url: null,
        thumbnail_path: null,
        pending_deltas: [
          { source_index: 0, quantity: -1, class_name: 'Listerine Cool Mint', unit_name: 'bottle' },
        ],
        summary: {
          contract: 'semantic-v1',
          event_type: 'product_change',
          review_reason: 'semantic_policy_not_accepted',
          semantic: {
            product: {
              name: 'Cool Mint',
              brand: 'Listerine',
              variant: '',
              size: '',
              package_type: 'bottle',
            },
            quantity: 1,
            quantity_basis: 'package_count',
            direction: 'taken',
          },
          ...(catalogStatus === undefined
            ? {}
            : {
                catalog_selection: {
                  contract: 'room-catalog-v1',
                  snapshot_id: `sha256:${'a'.repeat(64)}`,
                  status: catalogStatus,
                  inventory_item_id: null,
                },
              }),
          review: { item_name: 'Listerine Cool Mint', quantity: 1, direction: 'taken' },
        },
      });
    const [notOnList] = buildPendingInferenceReviews([semantic('not_on_list')]);
    expect(notOnList?.catalogStatus).toBe('not_on_list');
    expect(cameraLabelOf(notOnList!)).toBe('Listerine Cool Mint');
    expect(notOnListQuestion(notOnList!)).toBe('Listerine Cool Mint isn’t on Supply room’s list.');
    expect(notOnListQuestion({ ...notOnList!, roomName: null })).toBe(
      'Listerine Cool Mint isn’t on this room’s list.',
    );
    // A setup or stock check that blocks the reading is still what it asks first.
    expect(
      notOnListQuestion({
        ...notOnList!,
        guidance: { message: 'Check', action: 'Check', href: '/camera', blocksApproval: true },
      }),
    ).toBeNull();
    expect(notOnListQuestion(buildPendingInferenceReviews([semantic('uncertain')])[0]!)).toBeNull();
    expect(notOnList?.cameraProduct).toEqual({
      brand: 'Listerine',
      name: 'Cool Mint',
      variant: '',
      size: '',
      packageType: 'bottle',
    });
    expect(buildPendingInferenceReviews([semantic('uncertain')])[0]?.catalogStatus).toBe(
      'uncertain',
    );
    // A reading made without the room list, or with a status nobody wrote, says nothing.
    expect(buildPendingInferenceReviews([semantic(undefined)])[0]?.catalogStatus).toBeNull();
    expect(buildPendingInferenceReviews([semantic('maybe')])[0]?.catalogStatus).toBeNull();
    // Only a semantic reading carries a camera label; a text question has none.
    expect(
      buildPendingInferenceReviews([
        row({
          thumbnail_url: null,
          thumbnail_path: null,
          pending_deltas: [{ quantity: -1, class_name: 'Acme Rice' }],
          summary: {
            contract: 'text-v1',
            event_type: 'product_change',
            review: { item_name: 'Acme Rice', quantity: 1, direction: 'taken' },
          },
        }),
      ])[0],
    ).toMatchObject({ catalogStatus: null, cameraProduct: null });
  });

  it('keeps the package type the camera counted on each reading', () => {
    const [review] = buildPendingInferenceReviews([
      row({
        thumbnail_url: null,
        thumbnail_path: null,
        pending_deltas: [
          { quantity: -3, class_name: 'Acme Rice 1 kg', unit_name: ' bag ' },
          { quantity: -1, class_name: 'Acme Beans' },
        ],
        summary: {
          contract: 'semantic-v1',
          event_type: 'product_change',
          review: { item_name: 'Acme Rice 1 kg', quantity: 3, direction: 'taken' },
        },
      }),
    ]);
    expect(review?.deltas.map((delta) => delta.unitName)).toEqual(['bag', null]);
  });

  it('marks only the grabs the camera could not identify', () => {
    const [unresolved, named] = buildPendingInferenceReviews([
      row({
        id: 'named',
        captured_at: '2026-07-30T12:00:02.000Z',
        thumbnail_url: null,
        thumbnail_path: null,
        pending_deltas: [{ source_index: 0, quantity: -2, class_name: 'Acme Rice 1 kg' }],
        summary: {
          contract: 'semantic-v1',
          event_type: 'product_change',
          review_reason: 'semantic_policy_not_accepted',
          review: { item_name: 'Acme Rice 1 kg', quantity: 2, direction: 'taken' },
        },
      }),
      row({
        id: 'unresolved',
        captured_at: '2026-07-30T12:00:01.000Z',
        thumbnail_url: null,
        thumbnail_path: null,
        pending_deltas: [{ quantity: 0, confidence: 0, inventory_delta_direction: 'none' }],
        summary: {
          contract: 'text-v1',
          event_type: 'unresolved_activity',
          review_reason: 'action_unknown',
          display_text: 'Someone took something from this shelf.',
        },
      }),
    ]);
    expect(named?.unidentified).toBe(false);
    expect(unresolved?.unidentified).toBe(true);
  });

  it('ignores a summary display_text when event_type is not unresolved activity', () => {
    const [review] = buildPendingInferenceReviews([
      row({
        pending_deltas: [{ quantity: 0, confidence: 0.9, class_name: 'Noise' }],
        summary: { event_type: 'shelf_change', display_text: 'not an ambiguous note' },
      }),
    ]);
    expect(review?.activityNote).toBeNull();
    expect(review?.issues).toEqual([expect.stringMatching(/zero/i)]);
  });

  it('still flags a missing capture room alongside an activity note', () => {
    const [review] = buildPendingInferenceReviews([
      row({
        room_id: null,
        room_name: null,
        pending_deltas: [{ quantity: 0, confidence: 0, inventory_delta_direction: 'none' }],
        summary: { event_type: 'unresolved_activity', display_text: 'shelf was obstructed' },
      }),
    ]);
    expect(review?.activityNote).toBe('shelf was obstructed');
    expect(review?.issues).toEqual([expect.stringMatching(/room.*no longer available/i)]);
  });

  it('tolerates a malformed delta without dropping its siblings', () => {
    const [review] = buildPendingInferenceReviews([
      row({
        pending_deltas: [
          null,
          'garbage',
          { quantity: 2, confidence: 0.6, class_name: 'Real Item' },
        ],
      }),
    ]);
    expect(review?.deltas).toHaveLength(1);
    expect(review?.issues).toHaveLength(2);
    expect(review?.deltas[0]?.label).toBe('Real Item');
  });

  it('clamps an out-of-range confidence into [0,1]', () => {
    const [review] = buildPendingInferenceReviews([
      row({ pending_deltas: [{ quantity: 1, confidence: 87, class_name: 'Pct' }] }),
    ]);
    expect(review?.deltas[0]?.confidence).toBe(1);
  });

  it('orders reviews oldest first, the order one item’s readings are answered in', () => {
    const reviews = buildPendingInferenceReviews([
      row({
        id: 'new',
        captured_at: '2026-07-29T00:00:00.000Z',
        pending_deltas: [{ quantity: 1, confidence: 0.5 }],
      }),
      row({
        id: 'old',
        captured_at: '2026-07-01T00:00:00.000Z',
        pending_deltas: [{ quantity: 1, confidence: 0.5 }],
      }),
      row({
        id: 'old-b',
        captured_at: '2026-07-01T00:00:00.000Z',
        pending_deltas: [{ quantity: 1, confidence: 0.5 }],
      }),
    ]);
    expect(reviews.map((r) => r.resultId)).toEqual(['old', 'old-b', 'new']);
  });

  it('carries the database’s holds for each reading, and none for the rest', () => {
    const hold = {
      inventoryItemId: 'ITEM-1',
      kind: 'earlier_waiting',
      blockingResultId: 'r0',
    } as const;
    const [held, free] = buildPendingInferenceReviews(
      [
        row({
          id: 'held',
          captured_at: '2026-07-01T00:00:00.000Z',
          pending_deltas: [{ quantity: 1, confidence: 0.5 }],
        }),
        row({
          id: 'free',
          captured_at: '2026-07-02T00:00:00.000Z',
          pending_deltas: [{ quantity: 1, confidence: 0.5 }],
        }),
      ],
      Date.now(),
      null,
      new Map([['held', [hold]]]),
    );
    expect(held?.holds).toEqual([hold]);
    expect(holdFor(held!, 'item-1')).toEqual(hold);
    expect(holdFor(held!, 'item-2')).toBeNull();
    expect(holdFor(held!, null)).toBeNull();
    expect(free?.holds).toEqual([]);
  });
});

describe('reviewIssuesWithHolds', () => {
  it('names a held item by its current room name without changing the camera observation', () => {
    const [review] = buildPendingInferenceReviews([
      row({ pending_deltas: [{ inventory_item_id: 'item-1', class_name: 'Soap', quantity: -1 }] }),
    ]);
    review!.holds = [
      { inventoryItemId: 'ITEM-1', kind: 'earlier_waiting', blockingResultId: null },
    ];
    const targets = new Map([
      ['item-1', { name: '  Hand soap bottles  ', roomId: review!.roomId }],
    ]);
    expect(reviewIssuesWithHolds(review!, targets)).toEqual([
      'An earlier reading of Hand soap bottles is waiting. Answer that one first.',
    ]);
    expect(review!.deltas[0]?.label).toBe('Soap');
  });

  it.each(['moved', 'unnamed'] as const)(
    'does not use a %s target name for the held item',
    (reason) => {
      const [review] = buildPendingInferenceReviews([
        row({
          pending_deltas: [{ inventory_item_id: 'item-1', class_name: 'Soap', quantity: -1 }],
        }),
      ]);
      review!.holds = [
        { inventoryItemId: 'item-1', kind: 'earlier_waiting', blockingResultId: null },
      ];
      const targets = new Map([
        [
          'item-1',
          {
            name: reason === 'unnamed' ? '   ' : 'Other room soap',
            roomId: reason === 'moved' ? 'other-room' : review!.roomId,
          },
        ],
      ]);
      expect(reviewIssuesWithHolds(review!, targets)).toEqual([
        'An earlier reading of Soap is waiting. Answer that one first.',
      ]);
    },
  );

  it('adds item-specific hold explanations without turning them into stored review issues', () => {
    const [review] = buildPendingInferenceReviews([
      row({ pending_deltas: [{ inventory_item_id: 'item-1', class_name: 'Soap', quantity: -1 }] }),
    ]);
    review!.issues = ['Existing issue'];
    review!.holds = [
      { inventoryItemId: 'ITEM-1', kind: 'superseded', blockingResultId: null },
      { inventoryItemId: 'item-2', kind: 'earlier_waiting', blockingResultId: 'earlier' },
    ];
    expect(reviewIssuesWithHolds(review!)).toEqual([
      'Existing issue',
      'Soap’s count was changed after the camera saw this, so this reading can’t be added. If the count is right, choose Nothing changed. If it isn’t, count Soap now.',
      'An earlier reading of this item is waiting. Answer that one first.',
    ]);
    expect(review!.issues).toEqual(['Existing issue']);
  });

  it('names a catalog-only hold from the observed product when no delta names it', () => {
    const [review] = buildPendingInferenceReviews([
      row({
        thumbnail_url: null,
        thumbnail_path: null,
        summary: {
          contract: 'semantic-v1',
          review: { item_name: 'Soap', quantity: 1, direction: 'taken' },
        },
        pending_deltas: [{ quantity: -1, class_name: 'Soap' }],
      }),
    ]);
    review!.catalogChoiceId = 'item-1';
    review!.holds = [
      { inventoryItemId: 'item-1', kind: 'earlier_waiting', blockingResultId: 'earlier' },
    ];
    expect(reviewIssuesWithHolds(review!)).toEqual([
      'An earlier reading of Soap is waiting. Answer that one first.',
    ]);
    expect(review!.issues).toEqual([]);
  });

  it('preserves existing issues when there are no holds', () => {
    const [review] = buildPendingInferenceReviews([
      row({ pending_deltas: [{ quantity: -1, class_name: 'Soap' }] }),
    ]);
    expect(reviewIssuesWithHolds(review!)).toEqual(review!.issues);
  });
});

describe('shelfCountDiffers', () => {
  const evidence = {
    kind: 'individual',
    packages_moved: 1,
    units_per_package: 1,
    label_text: '',
    before: 4,
    after: 3,
  } as const;

  it('names both counts when the camera’s shelf count is not the room’s', () => {
    expect(
      shelfCountDiffers(
        { quantityEvidence: evidence, catalogChoiceId: 'item' },
        { id: 'ITEM', quantityOnHand: 10 },
      ),
    ).toEqual({ shelf: 4, room: 10 });
  });

  it('says nothing when they agree, the shelf was not counted, or the camera chose another item', () => {
    expect(
      shelfCountDiffers(
        { quantityEvidence: evidence, catalogChoiceId: 'item' },
        { id: 'item', quantityOnHand: 4 },
      ),
    ).toBeNull();
    expect(
      shelfCountDiffers(
        { quantityEvidence: { ...evidence, before: null, after: null }, catalogChoiceId: 'item' },
        { id: 'item', quantityOnHand: 10 },
      ),
    ).toBeNull();
    expect(
      shelfCountDiffers(
        { quantityEvidence: evidence, catalogChoiceId: 'other' },
        { id: 'item', quantityOnHand: 10 },
      ),
    ).toBeNull();
    expect(
      shelfCountDiffers({ quantityEvidence: null, catalogChoiceId: 'item' }, { id: 'item' }),
    ).toBeNull();
  });
});

describe('describePackaging', () => {
  it('explains a multi-unit package in plain language', () => {
    expect(
      describePackaging({
        quantity: 1,
        confidence: 1,
        package_type: 'case',
        units_per_package: 24,
        unit_name: 'bottles',
      }),
    ).toBe('1 case = 24 bottles');
  });

  it('returns null when there is nothing worth explaining', () => {
    expect(describePackaging({ quantity: 1, confidence: 1 })).toBeNull();
    expect(
      describePackaging({ quantity: 1, confidence: 1, units_per_package: 1, package_type: 'each' }),
    ).toBeNull();
  });

  it('omits the unit name when the workflow did not supply one', () => {
    expect(
      describePackaging({ quantity: 1, confidence: 1, package_type: 'box', units_per_package: 12 }),
    ).toBe('1 box = 12 units');
  });
});

describe('describeCameraReading', () => {
  function reading(signedQuantity: number, unitName: string | null) {
    const [review] = buildPendingInferenceReviews([
      row({
        pending_deltas: [
          { quantity: signedQuantity, confidence: 0, class_name: 'Rice', unit_name: unitName },
        ],
      }),
    ]);
    return review!.deltas[0]!;
  }

  it('states the count, the package the camera counted and the direction', () => {
    expect(describeCameraReading(reading(-3, 'bag'))).toBe('3 bags taken');
    expect(describeCameraReading(reading(1, 'box'))).toBe('1 box added');
    expect(describeCameraReading(reading(2, 'each'))).toBe('2 each added');
  });

  it('never invents a package the camera did not name', () => {
    expect(describeCameraReading(reading(-2, null))).toBe('2 taken');
  });
});

describe('local evidence (PM-475)', () => {
  it('builds the View affordance only when a count AND the producing helper are known', () => {
    const [withEvidence] = buildPendingInferenceReviews([
      row({
        agent_ref: 'agent-1',
        agent_request_id: 'req-1',
        captured_at: new Date().toISOString(),
        local_evidence_pairs: 2,
      }),
    ]);
    expect(withEvidence?.localEvidence).toEqual({
      agentId: 'agent-1',
      requestId: 'req-1',
      pairs: 2,
    });
  });

  it('rows without stored evidence look normal, not broken', () => {
    const [none] = buildPendingInferenceReviews([row({ local_evidence_pairs: 0 })]);
    expect(none?.localEvidence).toBeNull();

    const [absent] = buildPendingInferenceReviews([row({})]);
    expect(absent?.localEvidence).toBeNull();

    // A count with no way to reach the producing helper offers nothing.
    const [orphan] = buildPendingInferenceReviews([
      row({ local_evidence_pairs: 2, agent_ref: null, agent_request_id: null }),
    ]);
    expect(orphan?.localEvidence).toBeNull();
  });
});

describe('rankItemsByCameraLabel', () => {
  // The room list of the C1-dev cabinet, alphabetical as the review page sorts it.
  const ROOM = [
    '3M Nexcare Advanced Healing Pads',
    'Aquaphor Healing Ointment (small)',
    'Band-Aid Flexible Fabric Bandages',
    'Brut Classic Splash-On',
    'Equate Isopropyl Alcohol 70% 16 fl oz',
    'Leader Rubbing Alcohol 91% 16 fl oz',
    'Listerine Cool Mint Antiseptic Mouthwash',
    'Listerine Total Care Alcohol Free Mouthwash (large)',
    'Listerine Total Care Alcohol Free Mouthwash (small)',
    'Listerine Total Care Mouthwash',
    'The Humble Co. Toothpaste Tablets 60 ct',
    'TheraBreath Anticavity Oral Rinse',
    'Vaseline Blue Seal Petroleum Jelly (small)',
  ].map((name, index) => ({ id: `item-${index}`, name }));

  it('puts the closest name first for the label an uncertain reading carries', () => {
    const ranked = rankItemsByCameraLabel(ROOM, 'LISTERINE TOTAL CARE');
    // Raw word overlap ties three Listerine rows at 3; the share of words breaks it.
    expect(ranked.slice(0, 4).map((item) => item.name)).toEqual([
      'Listerine Total Care Mouthwash',
      'Listerine Total Care Alcohol Free Mouthwash (large)',
      'Listerine Total Care Alcohol Free Mouthwash (small)',
      'Listerine Cool Mint Antiseptic Mouthwash',
    ]);
    // Every item is still offered, once.
    expect(new Set(ranked.map((item) => item.id)).size).toBe(ROOM.length);
  });

  it('keeps the alphabetical order for items the label shares nothing with', () => {
    const ranked = rankItemsByCameraLabel(ROOM, 'LISTERINE TOTAL CARE');
    expect(ranked.slice(4).map((item) => item.name)).toEqual(
      ROOM.map((item) => item.name).filter((name) => !name.startsWith('Listerine')),
    );
  });

  it('leaves the list as it was without a label', () => {
    expect(rankItemsByCameraLabel(ROOM, '   ')).toEqual(ROOM);
  });
});

/** A semantic catalog reading as the gate leaves it, with the stamp it wrote. */
function catalogRow(
  selection: Record<string, unknown> | null,
  stamp: Record<string, unknown> | null,
  overrides: Partial<InferenceResultRow> = {},
  packageType = 'bottle',
  movement: { direction: 'added' | 'taken'; quantity: number } = {
    direction: 'taken',
    quantity: 1,
  },
): InferenceResultRow {
  const { direction, quantity } = movement;
  return row({
    thumbnail_url: null,
    thumbnail_path: null,
    created_at: '2026-07-30T12:00:05.000Z',
    pending_deltas: [
      {
        source_index: 0,
        quantity: direction === 'taken' ? -quantity : quantity,
        class_name: 'Listerine Cool Mint',
        unit_name: packageType,
      },
    ],
    summary: {
      contract: 'semantic-v1',
      event_type: 'product_change',
      review_reason: 'semantic_policy_not_accepted',
      quantity_evidence: { ...CHECKED_QUANTITY, packages_moved: quantity },
      semantic: {
        product: {
          name: 'Cool Mint',
          brand: 'Listerine',
          variant: '',
          size: '',
          package_type: packageType,
        },
        quantity,
        quantity_basis: 'package_count',
        direction,
      },
      ...(selection ? { catalog_selection: selection } : {}),
      ...(stamp ? { catalog_suggestion: stamp } : {}),
      review: { item_name: 'Listerine Cool Mint', quantity, direction },
    },
    ...overrides,
  });
}

const CHOICE = '5F910126-0000-4000-8000-0000000000AA';
const MATCHED = {
  contract: 'room-catalog-v1',
  snapshot_id: `sha256:${'a'.repeat(64)}`,
  status: 'matched',
  inventory_item_id: CHOICE,
};
const NOT_ON_LIST = { ...MATCHED, status: 'not_on_list', inventory_item_id: null };

describe('the catalog choice and the gate stamp', () => {
  it('reads the camera’s matched choice in lower case, and nothing else', () => {
    const [matched] = buildPendingInferenceReviews([catalogRow(MATCHED, null)]);
    expect(matched?.catalogChoiceId).toBe(CHOICE.toLowerCase());
    const [notOnList] = buildPendingInferenceReviews([catalogRow(NOT_ON_LIST, null)]);
    expect(notOnList?.catalogChoiceId).toBeNull();
    const [malformed] = buildPendingInferenceReviews([
      catalogRow({ ...MATCHED, inventory_item_id: 'not-a-uuid' }, null),
    ]);
    expect(malformed?.catalogChoiceId).toBeNull();
  });

  it.each([
    'survived',
    'not_matched',
    'snapshot_changed_or_truncated',
    'unit_mismatch',
    'duplicate_active_row',
    'out_of_range',
    'no_canonical',
    'not_in_catalog',
    'row_removed_or_other_room',
    // What cards stamped before 20261012180000 carry.
    'row_gate_failed',
  ])('reads the stamp reason %s', (reason) => {
    const [review] = buildPendingInferenceReviews([
      catalogRow(MATCHED, { suggested_inventory_item_id: null, reason }),
    ]);
    expect(review?.catalogStampReason).toBe(reason);
  });

  it('ignores a stamp reason nobody writes', () => {
    const [review] = buildPendingInferenceReviews([
      catalogRow(MATCHED, { suggested_inventory_item_id: null, reason: 'maybe' }),
    ]);
    expect(review?.catalogStampReason).toBeNull();
    expect(buildPendingInferenceReviews([catalogRow(MATCHED, null)])[0]?.catalogStampReason).toBe(
      null,
    );
  });

  it('carries when the reading reached the cloud', () => {
    expect(buildPendingInferenceReviews([catalogRow(MATCHED, null)])[0]?.receivedAt).toBe(
      '2026-07-30T12:00:05.000Z',
    );
    expect(
      buildPendingInferenceReviews([catalogRow(MATCHED, null, { created_at: undefined })])[0]
        ?.receivedAt,
    ).toBeNull();
  });
});

describe('unitAdvice', () => {
  const mismatch = (packageType = 'bottle') =>
    buildPendingInferenceReviews([
      catalogRow(
        MATCHED,
        { suggested_inventory_item_id: null, reason: 'unit_mismatch' },
        {},
        packageType,
      ),
    ])[0]!;
  const item = (unit: string | null) => ({ id: CHOICE.toLowerCase(), name: 'Soap', unit });

  it('asks a one-at-a-time item whether one is one of the camera’s packages', () => {
    for (const unit of ['each', ' EA ', 'pcs']) {
      expect(unitAdvice(mismatch(), [item(unit)])).toEqual({
        kind: 'count_in_package',
        item: item(unit),
        packageType: 'bottle',
      });
    }
  });

  it('only tells an item counted in cases or packs which unit to answer in', () => {
    expect(unitAdvice(mismatch(), [item('case')])).toEqual({
      kind: 'counted_in_other_unit',
      item: item('case'),
      unit: 'case',
      packageType: 'bottle',
    });
    expect(unitAdvice(mismatch('box'), [item('bottle')])?.kind).toBe('counted_in_other_unit');
  });

  it('says nothing once the item is counted in the package, as it is after "Count in bottles"', () => {
    expect(unitAdvice(mismatch(), [item('bottle')])).toBeNull();
    expect(unitAdvice(mismatch(), [item('Bottles')])).toBeNull();
    // A jar is a bottle to the gate (D3d).
    expect(unitAdvice(mismatch(), [item('jar')])).toBeNull();
  });

  it('says nothing about a package of each against an item counted ea', () => {
    expect(unitAdvice(mismatch('each'), [item('ea')])).toBeNull();
  });

  it('says nothing for another stamp, a choice not in the room, a blocked card or no unit', () => {
    const survived = buildPendingInferenceReviews([
      catalogRow(MATCHED, { suggested_inventory_item_id: CHOICE, reason: 'survived' }),
    ])[0]!;
    expect(unitAdvice(survived, [item('each')])).toBeNull();
    expect(unitAdvice(mismatch(), [{ ...item('each'), id: 'other' }])).toBeNull();
    expect(
      unitAdvice(
        {
          ...mismatch(),
          guidance: { message: 'Check', action: 'Check', href: '/camera', blocksApproval: true },
        },
        [item('each')],
      ),
    ).toBeNull();
    expect(unitAdvice({ ...mismatch(), issues: ['Broken'] }, [item('each')])).toBeNull();
    expect(unitAdvice(mismatch(), [item(null)])).toBeNull();
    expect(unitAdvice(mismatch(), [item('  ')])).toBeNull();
  });
});

describe('countsInOtherPackage', () => {
  it('is true only for a package unit that is not the camera’s', () => {
    expect(countsInOtherPackage({ unit: 'case' }, 'bottle')).toBe(true);
    expect(countsInOtherPackage({ unit: 'box' }, 'bottle')).toBe(true);
    expect(countsInOtherPackage({ unit: 'bottle' }, 'bottle')).toBe(false);
    expect(countsInOtherPackage({ unit: 'jar' }, 'bottle')).toBe(false);
    expect(countsInOtherPackage({ unit: 'each' }, 'bottle')).toBe(false);
    expect(countsInOtherPackage({ unit: null }, 'bottle')).toBe(false);
    expect(countsInOtherPackage({ unit: 'case' }, null)).toBe(false);
  });
});

/** A reading as the queue read hands it over: still waiting, in its capture room. */
function undecidedOf(reading: InferenceResultRow): UndecidedReading {
  return {
    id: reading.id,
    source_room_id: reading.room_id,
    summary: reading.summary,
    captured_at: reading.captured_at,
    created_at: reading.created_at,
  };
}

/** Built as the queue builds it, where no other reading of the room is waiting. */
function alone(reading: InferenceResultRow) {
  return buildPendingInferenceReviews([reading], undefined, [undecidedOf(reading)])[0]!;
}

describe('addFromReadingOffer', () => {
  const notOnList = alone(catalogRow(NOT_ON_LIST, null));
  /** The camera saw `quantity` bottles go on the shelf. */
  const putOnShelf = (quantity: number, selection: Record<string, unknown> = NOT_ON_LIST) =>
    alone(catalogRow(selection, null, {}, 'bottle', { direction: 'added', quantity }));

  it('leads a not-on-list card with the camera’s own name and package', () => {
    expect(addFromReadingOffer(notOnList)).toEqual({
      name: 'Listerine Cool Mint',
      packageType: 'bottle',
      primary: true,
      sameNameItemId: null,
      addedSince: [],
      ask: 'count_left',
      shelfCount: null,
    });
  });

  it('adds what the camera saw go on the shelf in one tap, with the camera’s count', () => {
    expect(addFromReadingOffer(putOnShelf(2))).toEqual({
      name: 'Listerine Cool Mint',
      packageType: 'bottle',
      primary: true,
      sameNameItemId: null,
      addedSince: [],
      ask: 'confirm_added',
      shelfCount: 2,
    });
    // Quantity evidence caps a measured movement at 10,000; the older generic
    // delta limit is higher, but no longer makes its unchecked count a one tap.
    expect(addFromReadingOffer(putOnShelf(10_000))?.shelfCount).toBe(10_000);
    expect(addFromReadingOffer(putOnShelf(MAX_INFERENCE_DELTA_QUANTITY))).toMatchObject({
      ask: 'count_on_shelf',
      shelfCount: null,
    });
  });

  it.each([
    ['added', 'count_on_shelf'],
    ['taken', 'count_left'],
  ] as const)('asks for the shelf count after an unchecked %s movement', (direction, ask) => {
    const reading = catalogRow(NOT_ON_LIST, null, {}, 'bottle', { direction, quantity: 2 });
    const unchecked = alone({
      ...reading,
      summary: { ...(reading.summary as Record<string, unknown>), quantity_evidence: null },
    });
    expect(unchecked.countUnchecked).toBe(true);
    expect(unchecked.sameProductPending).toBe(false);
    expect(addFromReadingOffer(unchecked)).toMatchObject({ ask, shelfCount: null });
  });

  it('asks only how many are left after a take: the shelf before it was never counted', () => {
    const taken = alone(
      catalogRow(NOT_ON_LIST, null, {}, 'bottle', { direction: 'taken', quantity: 3 }),
    );
    expect(addFromReadingOffer(taken)).toMatchObject({ ask: 'count_left', shelfCount: null });
  });

  it('is a secondary choice on a card that could not tell which item', () => {
    const uncertain = buildPendingInferenceReviews([
      catalogRow({ ...NOT_ON_LIST, status: 'uncertain' }, null),
    ])[0]!;
    expect(addFromReadingOffer(uncertain)?.primary).toBe(false);
    // A second choice keeps the name-and-count form, even for a put-back.
    expect(
      addFromReadingOffer(putOnShelf(2, { ...NOT_ON_LIST, status: 'uncertain' })),
    ).toMatchObject({ primary: false, ask: 'count_on_shelf', shelfCount: null });
  });

  it('puts picking first when an item of the room has the very name the camera read', () => {
    const items = [
      { id: 'item-9', name: '  LISTERINE  cool mint' },
      { id: 'item-1', name: 'Gauze' },
    ];
    const offer = addFromReadingOffer(notOnList, items);
    expect(offer).toMatchObject({ primary: false, sameNameItemId: 'item-9' });
    expect(addFromReadingOffer(putOnShelf(2), items)).toMatchObject({
      primary: false,
      ask: 'count_on_shelf',
      shelfCount: null,
    });
  });

  it('keeps the name-and-count form when the reading does not say which way it went', () => {
    const added = putOnShelf(2);
    const context = added.reviewContext!;
    const delta = added.deltas[0]!;
    const inDoubt = { ask: 'count_on_shelf', shelfCount: null };
    // The reading names no direction, or none at all (an older row).
    expect(
      addFromReadingOffer({ ...added, reviewContext: { ...context, direction: null } }),
    ).toMatchObject(inDoubt);
    expect(addFromReadingOffer({ ...added, reviewContext: null })).toMatchObject(inDoubt);
    // The reading says taken while the stored change adds, and the other way round.
    expect(
      addFromReadingOffer({ ...added, reviewContext: { ...context, direction: 'remove' } }),
    ).toMatchObject(inDoubt);
    expect(
      addFromReadingOffer({ ...notOnList, reviewContext: { ...context, direction: 'add' } }),
    ).toMatchObject(inDoubt);
    // The workflow's stated direction contradicts the stored sign.
    expect(
      addFromReadingOffer({ ...added, deltas: [{ ...delta, directionConflict: true }] }),
    ).toMatchObject(inDoubt);
  });

  it('keeps the name-and-count form when the camera’s count is in doubt', () => {
    const added = putOnShelf(2);
    const context = added.reviewContext!;
    const delta = added.deltas[0]!;
    const inDoubt = { ask: 'count_on_shelf', shelfCount: null };
    // The stored change and the reading disagree on how many.
    expect(
      addFromReadingOffer({ ...added, reviewContext: { ...context, quantity: 3 } }),
    ).toMatchObject(inDoubt);
    // More than any camera change may carry, read from a row or stated outright.
    expect(addFromReadingOffer(putOnShelf(MAX_INFERENCE_DELTA_QUANTITY + 1))).toMatchObject(
      inDoubt,
    );
    const tooMany = MAX_INFERENCE_DELTA_QUANTITY + 1;
    expect(
      addFromReadingOffer({
        ...added,
        deltas: [{ ...delta, signedQuantity: tooMany }],
        reviewContext: { ...context, quantity: tooMany },
      }),
    ).toMatchObject(inDoubt);
    // Counted in another package than the one the add takes as the unit.
    expect(
      addFromReadingOffer({ ...added, deltas: [{ ...delta, unitName: 'case' }] }),
    ).toMatchObject(inDoubt);
    // The same package, written differently, is the same count.
    expect(
      addFromReadingOffer({ ...added, deltas: [{ ...delta, unitName: ' Bottle ' }] }),
    ).toMatchObject({ ask: 'confirm_added', shelfCount: 2 });
  });

  it('is not offered where a one-tap, a pick or nothing else is the answer', () => {
    const delta = notOnList.deltas[0]!;
    expect(
      addFromReadingOffer({ ...notOnList, deltas: [{ ...delta, inventoryItemId: 'item-1' }] }),
    ).toBeNull();
    expect(
      addFromReadingOffer({
        ...notOnList,
        deltas: [{ ...delta, suggestedInventoryItemId: 'item-1' }],
      }),
    ).toBeNull();
    expect(addFromReadingOffer({ ...notOnList, deltas: [delta, delta] })).toBeNull();
    expect(addFromReadingOffer({ ...notOnList, roomId: null })).toBeNull();
    expect(addFromReadingOffer({ ...notOnList, issues: ['Broken'] })).toBeNull();
    expect(addFromReadingOffer({ ...notOnList, cameraProduct: null })).toBeNull();
    const text = buildPendingInferenceReviews([
      row({
        thumbnail_url: null,
        thumbnail_path: null,
        pending_deltas: [{ quantity: -1, class_name: 'Acme Rice' }],
        summary: {
          contract: 'text-v1',
          event_type: 'product_change',
          review: { item_name: 'Acme Rice', quantity: 1, direction: 'taken' },
        },
      }),
    ])[0]!;
    expect(addFromReadingOffer(text)).toBeNull();
  });

  it('keeps the prefilled name within the add’s 200 characters', () => {
    const long = {
      brand: 'B'.repeat(80),
      name: 'N'.repeat(110),
      variant: 'V'.repeat(80),
      size: 'S'.repeat(8),
      packageType: 'bottle',
    };
    expect(addNamePrefill(long)).toBe(`${long.brand} ${long.name} ${long.size}`);
    expect(addNamePrefill({ ...long, name: 'N'.repeat(120), size: 'S'.repeat(40) })).toHaveLength(
      ADD_NAME_MAX,
    );
    expect(
      addFromReadingOffer({ ...notOnList, cameraProduct: long })!.name.length,
    ).toBeLessThanOrEqual(ADD_NAME_MAX);
  });
});

/**
 * One reach of a product the room does not list, read as `product` (the
 * Listerine Cool Mint bottle unless it says otherwise).
 */
function reach(
  id: string,
  movement: { direction: 'added' | 'taken'; quantity: number },
  product: Partial<Record<'brand' | 'name' | 'variant' | 'size', string>> = {},
  overrides: Partial<InferenceResultRow> = {},
): InferenceResultRow {
  const base = catalogRow(NOT_ON_LIST, null, { id, ...overrides }, 'bottle', movement);
  const summary = base.summary as {
    semantic: { product: Record<string, string> };
    review: Record<string, unknown>;
  };
  const read = { ...summary.semantic.product, ...product };
  const label = [read.brand, read.name, read.variant, read.size].filter(Boolean).join(' ');
  return {
    ...base,
    summary: {
      ...summary,
      semantic: { ...summary.semantic, product: read },
      review: { ...summary.review, item_name: label },
    },
  };
}

describe('the one-tap add while other readings of the product are waiting', () => {
  /** Built as the queue read builds them, with `waiting` still undecided. */
  const queue = (rows: InferenceResultRow[], waiting: UndecidedReading[] = rows.map(undecidedOf)) =>
    buildPendingInferenceReviews(rows, undefined, waiting);
  const typed = { primary: true, ask: 'count_on_shelf', shelfCount: null };
  const putTwo = reach('reach-1', { direction: 'added', quantity: 2 });
  const later = { captured_at: '2026-07-30T12:01:00.000Z' };

  it('asks every card for the shelf count while two readings of one new product wait', () => {
    // Reach 1 put 2 bottles on the shelf, reach 2 one more. A one tap on either
    // would write its own reach alone, and the other card could then never apply.
    const reviews = queue([
      putTwo,
      reach('reach-2', { direction: 'added', quantity: 1 }, {}, later),
    ]);
    expect(reviews.map((review) => [review.resultId, review.sameProductPending])).toEqual([
      ['reach-1', true],
      ['reach-2', true],
    ]);
    for (const review of reviews) expect(addFromReadingOffer(review)).toMatchObject(typed);
  });

  it('asks for the shelf count, not how many are left, when a take shares the product', () => {
    const reviews = queue([
      putTwo,
      reach('reach-2', { direction: 'taken', quantity: 1 }, {}, later),
    ]);
    for (const review of reviews) expect(addFromReadingOffer(review)).toMatchObject(typed);
  });

  it('keeps the one tap for the only reading of the product', () => {
    const [review] = queue([putTwo]);
    expect(review?.sameProductPending).toBe(false);
    expect(addFromReadingOffer(review!)).toMatchObject({ ask: 'confirm_added', shelfCount: 2 });
  });

  it('holds the one tap back for any other new-product reading waiting, whatever its name', () => {
    // Names are not proof: the camera may write the same product differently on
    // the next reach, so any reading not tied to a listed item may be this one.
    const rice = reach(
      'reach-2',
      { direction: 'added', quantity: 1 },
      {
        brand: 'Acme',
        name: 'Brown Rice',
      },
    );
    const [review] = queue([putTwo], [undecidedOf(putTwo), undecidedOf(rice)]);
    expect(review?.sameProductPending).toBe(true);
    expect(addFromReadingOffer(review!)).toMatchObject(typed);
    const uncertain = catalogRow(
      { ...MATCHED, status: 'uncertain', inventory_item_id: null },
      null,
      { id: 'reach-3' },
      'bottle',
      { direction: 'added', quantity: 1 },
    );
    const [unsure] = queue([putTwo], [undecidedOf(putTwo), undecidedOf(uncertain)]);
    expect(addFromReadingOffer(unsure!)).toMatchObject(typed);
  });

  it('keeps the one tap when the other reading is of an item already on the list', () => {
    const tied: UndecidedReading[] = [
      // The camera chose a listed item.
      undecidedOf(catalogRow(MATCHED, null, { id: 'reach-2' })),
      // The gate suggested one.
      undecidedOf(
        catalogRow(
          { ...MATCHED, status: 'uncertain', inventory_item_id: null },
          { suggested_inventory_item_id: CHOICE, reason: 'survived' },
          { id: 'reach-2' },
        ),
      ),
      // A change that names one.
      {
        ...undecidedOf(catalogRow(null, null, { id: 'reach-2' })),
        pending_deltas: [{ quantity: -1, class_name: 'Gloves', inventory_item_id: 'item-gloves' }],
      },
    ];
    for (const other of tied) {
      const [nearby] = queue([putTwo], [undecidedOf(putTwo), other]);
      expect(nearby?.sameProductPending).toBe(true);
      const [review] = queue(
        [putTwo],
        [undecidedOf(putTwo), { ...other, captured_at: '2026-07-30T12:05:00.000Z' }],
      );
      expect(review?.sameProductPending).toBe(false);
      expect(addFromReadingOffer(review!)).toMatchObject({ ask: 'confirm_added', shelfCount: 2 });
    }
  });

  it('keeps the one tap when the other reading of the product was in another room', () => {
    const elsewhere = reach(
      'reach-2',
      { direction: 'added', quantity: 1 },
      {},
      { room_id: 'room-2' },
    );
    const [review] = queue([putTwo], [undecidedOf(putTwo), undecidedOf(elsewhere)]);
    expect(addFromReadingOffer(review!)).toMatchObject({ ask: 'confirm_added', shelfCount: 2 });
  });

  it('does not count a reading that was already approved or rejected', () => {
    const other = undecidedOf(reach('reach-2', { direction: 'added', quantity: 1 }));
    for (const status of ['approved', 'rejected']) {
      const [review] = queue([putTwo], [undecidedOf(putTwo), { ...other, status }]);
      expect(addFromReadingOffer(review!)).toMatchObject({ ask: 'confirm_added', shelfCount: 2 });
    }
    const [waiting] = queue([putTwo], [undecidedOf(putTwo), { ...other, status: 'needs_review' }]);
    expect(addFromReadingOffer(waiting!)).toMatchObject(typed);
  });

  it('knows the product however the camera wrote it on the other reach', () => {
    const readAs: Partial<Record<'brand' | 'name' | 'variant' | 'size', string>>[] = [
      { brand: 'LISTERINE', name: '  cool   MINT ' },
      { brand: '', name: 'Listerine Cool Mint' },
      { name: 'Mint Cool' },
      // The same brand and name: a size or variant read on one reach only.
      { size: '500 ml' },
      { variant: 'Zero Alcohol' },
      // The brand not visible on this reach, or the words split another way.
      { brand: '', name: 'Cool Mint' },
      { name: 'Cool Mint Mouthwash' },
      { name: 'Coolmint' },
      { brand: 'Listerine Cool Mint', name: 'Antiseptic' },
    ];
    for (const product of readAs) {
      const other = reach('reach-2', { direction: 'added', quantity: 1 }, product);
      const [review] = queue([putTwo], [undecidedOf(putTwo), undecidedOf(other)]);
      expect(review?.sameProductPending).toBe(true);
      expect(addFromReadingOffer(review!)).toMatchObject(typed);
    }
  });

  it('treats a waiting reading that names no product as possibly this one', () => {
    // The camera could not tell what a grab on this shelf was: it may have been
    // another reach of this product.
    const grab: UndecidedReading = {
      id: 'grab-1',
      source_room_id: 'room-1',
      summary: {
        contract: 'text-v1',
        event_type: 'unresolved_activity',
        display_text: 'Someone took something from this shelf.',
      },
    };
    const [review] = queue([putTwo], [undecidedOf(putTwo), grab]);
    expect(addFromReadingOffer(review!)).toMatchObject(typed);
    const [elsewhere] = queue(
      [putTwo],
      [undecidedOf(putTwo), { ...grab, source_room_id: 'room-2' }],
    );
    expect(addFromReadingOffer(elsewhere!)).toMatchObject({ ask: 'confirm_added' });
  });

  it('holds the one tap back when the read did not see every waiting reading', () => {
    const unknown = buildPendingInferenceReviews([putTwo])[0]!;
    expect(unknown.sameProductPending).toBeNull();
    expect(addFromReadingOffer(unknown)).toMatchObject(typed);
    const taken = buildPendingInferenceReviews([
      reach('reach-3', { direction: 'taken', quantity: 1 }),
    ])[0]!;
    expect(addFromReadingOffer(taken)).toMatchObject(typed);
  });

  it('asks the route’s question the same way at the tap', () => {
    const others = [
      undecidedOf(putTwo),
      undecidedOf(reach('reach-2', { direction: 'added', quantity: 1 })),
    ];
    expect(
      oneTapHeldBack('reach-1', 'room-1', [undecidedOf(putTwo)], {
        capturedAt: putTwo.captured_at,
        receivedAt: putTwo.created_at ?? null,
        now: Date.parse('2026-07-30T13:00:00Z'),
      }),
    ).toBe(false);
    expect(
      oneTapHeldBack('reach-1', 'room-1', others, {
        capturedAt: putTwo.captured_at,
        receivedAt: null,
        now: Date.parse('2026-07-30T13:00:00Z'),
      }),
    ).toBe(true);
    expect(
      oneTapHeldBack('reach-1', 'room-1', null, {
        capturedAt: putTwo.captured_at,
        receivedAt: null,
        now: Date.now(),
      }),
    ).toBe(true);
    // No room: nothing vouches for the camera's count.
    expect(
      oneTapHeldBack('reach-1', null, [undecidedOf(putTwo)], {
        capturedAt: putTwo.captured_at,
        receivedAt: null,
        now: Date.now(),
      }),
    ).toBe(true);
  });
});

describe('one-tap timing and duplicate-row safety', () => {
  const capturedAt = '2026-07-30T12:00:00.000Z';
  const receivedAt = '2026-07-30T12:10:00.000Z';
  const receipt = Date.parse(receivedAt);
  const timing = { capturedAt, receivedAt, now: receipt + 180_000 };
  const reading = {
    ...catalogRow(NOT_ON_LIST, null, {}, 'bottle', { direction: 'added', quantity: 2 }),
    captured_at: capturedAt,
    created_at: receivedAt,
  };
  const other = (overrides: Partial<UndecidedReading> = {}): UndecidedReading => ({
    id: 'other',
    source_room_id: 'room-1',
    captured_at: capturedAt,
    status: 'pending',
    ...overrides,
  });
  const reviewAt = (now: number, waiting: UndecidedReading[] | null = []) =>
    buildPendingInferenceReviews([reading], now, waiting)[0]!;

  it('waits three minutes after receipt, including buffered captures, with an exact boundary', () => {
    expect(ONE_TAP_SETTLE_MS).toBe(180_000);
    expect(reviewAt(receipt + 179_999)).toMatchObject({
      sameProductPending: true,
      oneTapSettlesAt: '2026-07-30T12:13:00.000Z',
    });
    expect(reviewAt(receipt + 180_000)).toMatchObject({
      sameProductPending: false,
      oneTapSettlesAt: null,
    });
    expect(
      oneTapHeldBack(reading.id, 'room-1', [], {
        ...timing,
        receivedAt: null,
        now: Date.parse(capturedAt) + 179_999,
      }),
    ).toBe(true);
    expect(
      oneTapHeldBack(reading.id, 'room-1', [], {
        capturedAt: 'bad',
        receivedAt: null,
        now: receipt,
      }),
    ).toBe(true);
    expect(oneTapHeldBack(reading.id, 'room-1', [], { ...timing, receivedAt: 'bad' })).toBe(true);
  });

  it('includes gate-pending readings, but not decided readings or other rooms', () => {
    expect(reviewAt(timing.now, [other()]).sameProductPending).toBe(true);
    expect(reviewAt(timing.now, [other({ source_room_id: 'room-2' })]).sameProductPending).toBe(
      false,
    );
    expect(reviewAt(timing.now, [other({ status: 'rejected' })]).sameProductPending).toBe(false);
    expect(reviewAt(receipt, [other()]).oneTapSettlesAt).toBeNull();
    expect(reviewAt(receipt, null).oneTapSettlesAt).toBeNull();
    expect(oneTapHeldBack(reading.id, null, [], timing)).toBe(true);
    expect(oneTapHeldBack(reading.id, 'room-1', null, timing)).toBe(true);
  });

  it.each([
    [60_000, true],
    [120_000, true],
    [120_001, false],
    [300_000, false],
  ])('holds tied readings %i ms apart: %s', (gap, held) => {
    const tied = other({
      captured_at: new Date(Date.parse(capturedAt) + gap).toISOString(),
      pending_deltas: [{ inventory_item_id: CHOICE }],
    });
    expect(oneTapHeldBack(reading.id, 'room-1', [tied], timing)).toBe(held);
  });

  it('fails closed for unknown burst times, but a zero burst window disables that rule', () => {
    for (const captured_at of [capturedAt, 'invalid', null]) {
      const tied = other({ captured_at, pending_deltas: [{ inventory_item_id: CHOICE }] });
      expect(oneTapHeldBack(reading.id, 'room-1', [tied], timing)).toBe(true);
      expect(
        oneTapHeldBack(reading.id, 'room-1', [tied], timing, {
          settleMs: ONE_TAP_SETTLE_MS,
          tiedBurstMs: 0,
        }),
      ).toBe(false);
    }
  });

  it('holds a second differently named reach after any room item was added', () => {
    const review = reviewAt(timing.now);
    const items = [
      { id: 'new', name: 'Cool Mint Listerine', createdAt: '2026-07-30T12:01:00.000Z' },
    ];
    const offer = addFromReadingOffer(review, items);
    expect(offer).toMatchObject({
      primary: false,
      ask: 'count_on_shelf',
      shelfCount: null,
      sameNameItemId: null,
      addedSince: [{ id: 'new', name: 'Cool Mint Listerine' }],
    });
    expect(
      addFromReadingOffer(review, [{ ...items[0]!, createdAt: '2026-07-30T11:59:00.000Z' }]),
    ).toMatchObject({ ask: 'confirm_added', shelfCount: 2, addedSince: [] });
    expect(addedSinceQuestion(review, offer)).toBe(
      'You added Cool Mint Listerine to Supply room after the camera saw this. If it is the same product, its count already includes it — choose Nothing changed.',
    );
    expect(addedSinceQuestion({ ...review, roomName: null }, offer, 'tap Dismiss')).toContain(
      'to this room after',
    );
    expect(addedSinceQuestion(review, offer, 'tap Dismiss')).toContain('— tap Dismiss.');
    const three = addFromReadingOffer(review, [
      ...items,
      { ...items[0]!, id: 'two' },
      { ...items[0]!, id: 'three' },
    ]);
    expect(addedSinceQuestion(review, three)).toContain('Cool Mint Listerine and 2 more');
    expect(addedSinceQuestion(review, addFromReadingOffer(review))).toBeNull();
  });
});

describe('itemAddedAfterReading', () => {
  const reading = {
    capturedAt: '2026-07-30T12:00:00.000Z',
    receivedAt: '2026-07-30T12:00:05.000Z',
  };

  it('is true for an item created after the camera saw the change', () => {
    expect(itemAddedAfterReading(reading, { createdAt: '2026-07-30T12:01:00.000Z' })).toBe(true);
    expect(itemAddedAfterReading(reading, { createdAt: '2026-07-29T12:00:00.000Z' })).toBe(false);
  });

  it('uses the earlier of capture and receipt, so a fast Helper clock cannot hide one', () => {
    // The Helper's clock ran a day fast: the cloud's receipt is the real time.
    const fast = { capturedAt: '2026-07-31T12:00:00.000Z', receivedAt: '2026-07-30T12:00:05.000Z' };
    expect(itemAddedAfterReading(fast, { createdAt: '2026-07-30T18:00:00.000Z' })).toBe(true);
  });

  it('is false when a time is unknown', () => {
    expect(itemAddedAfterReading(reading, { createdAt: null })).toBe(false);
    expect(itemAddedAfterReading(reading, {})).toBe(false);
    expect(
      itemAddedAfterReading(
        { capturedAt: 'garbage', receivedAt: null },
        { createdAt: '2026-07-30T12:01:00.000Z' },
      ),
    ).toBe(false);
  });
});

describe('predatesStartingStock', () => {
  const EPOCH = '9b2f4a1e-5c3d-4e6f-8a7b-0c1d2e3f4a5b';
  const OLD_EPOCH = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
  const area = 'monitoring-v1:room-1:0:0:500000000:500000000';

  it('is false while the room has never been counted', () => {
    expect(
      predatesStartingStock({ monitoring_config_revision: area, room_capture_epoch: null }),
    ).toBe(false);
    expect(
      predatesStartingStock({ monitoring_config_revision: area, room_capture_epoch: '' }),
    ).toBe(false);
    expect(predatesStartingStock({ monitoring_config_revision: null })).toBe(false);
  });

  it('is false for a reading captured after the current count', () => {
    expect(
      predatesStartingStock({
        monitoring_config_revision: `${area}:stock:${EPOCH}`,
        room_capture_epoch: EPOCH,
      }),
    ).toBe(false);
  });

  it('is true for a reading stamped with an earlier count', () => {
    expect(
      predatesStartingStock({
        monitoring_config_revision: `${area}:stock:${OLD_EPOCH}`,
        room_capture_epoch: EPOCH,
      }),
    ).toBe(true);
  });

  it('is true for a reading from before the room was ever counted, once it has been', () => {
    // The approval trigger compares `right(revision, 43)` with ':stock:<epoch>',
    // so a revision with no stock suffix, or none at all, is refused.
    for (const revision of [area, '', null, undefined]) {
      expect(
        predatesStartingStock({ monitoring_config_revision: revision, room_capture_epoch: EPOCH }),
      ).toBe(true);
    }
  });

  const beforeCount = {
    monitoring_config_revision: `${area}:stock:${OLD_EPOCH}`,
    room_capture_epoch: EPOCH,
  };

  it('flags a change aimed at a room item with one plain sentence, and offers no add', () => {
    const stale = alone(
      catalogRow(
        MATCHED,
        { suggested_inventory_item_id: CHOICE, reason: 'survived' },
        {
          ...beforeCount,
          pending_deltas: [
            {
              source_index: 0,
              quantity: -1,
              class_name: 'Listerine Cool Mint',
              unit_name: 'bottle',
              suggested_inventory_item_id: CHOICE,
            },
          ],
        },
      ),
    );
    expect(stale.issues).toEqual([PREDATES_STARTING_STOCK]);
    expect(addFromReadingOffer(stale)).toBeNull();
    const resolved = alone(
      catalogRow(null, null, {
        ...beforeCount,
        pending_deltas: [{ source_index: 0, quantity: 2, inventory_item_id: 'item-1' }],
      }),
    );
    expect(resolved.issues).toEqual([PREDATES_STARTING_STOCK]);
  });

  it('keeps the add for a product the room never listed, saying nothing about the count', () => {
    // The count never held this product, and adding it closes the reading
    // without an approval, so the epoch guard never meets it.
    const notOnList = alone(catalogRow(NOT_ON_LIST, null, beforeCount));
    expect(notOnList.issues).toEqual([]);
    expect(addFromReadingOffer(notOnList)).toMatchObject({ primary: true });
    // The camera chose a row that is no longer live in the room: the same.
    const gone = alone(
      catalogRow(
        MATCHED,
        { suggested_inventory_item_id: null, reason: 'row_removed_or_other_room' },
        beforeCount,
      ),
    );
    expect(gone.issues).toEqual([]);
    expect(addFromReadingOffer(gone)).not.toBeNull();
    // A grab the camera could not name is a question, not a change to an item.
    const [unnamed] = buildPendingInferenceReviews([
      row({
        ...beforeCount,
        thumbnail_url: null,
        thumbnail_path: null,
        summary: {
          contract: 'text-v1',
          event_type: 'unresolved_activity',
          review_reason: 'action_unknown',
          display_text: 'Someone reached in',
        },
        pending_deltas: [{ quantity: 0, confidence: 0 }],
      }),
    ]);
    expect(unnamed?.issues).toEqual([]);
  });

  it.each([
    'no_canonical',
    'unit_mismatch',
    'out_of_range',
    'not_in_catalog',
    'duplicate_active_row',
  ])('flags a room choice the gate held back as %s, whose row is still in the room', (reason) => {
    const held = alone(
      catalogRow(MATCHED, { suggested_inventory_item_id: null, reason }, beforeCount),
    );
    expect(held.issues).toEqual([PREDATES_STARTING_STOCK]);
  });

  it('takes the live-row stamps from the branch after the gate finds the row in the room', () => {
    const sql = readFileSync(
      new URL(
        '../../../../../supabase/migrations/20261013033052_camera_stock_quantity_guard.sql',
        import.meta.url,
      ),
      'utf8',
    );
    // Everything set after `if v_row_id is null then … 'row_removed_or_other_room'`
    // and before the survivor is a held-back choice of a live row.
    const branch = sql.slice(
      sql.indexOf("v_reason := 'row_removed_or_other_room'"),
      sql.indexOf("v_reason := 'survived'"),
    );
    const stamps = [...branch.matchAll(/v_reason := '([a-z_]+)'/g)]
      .map((match) => match[1])
      .filter((stamp) => stamp !== 'row_removed_or_other_room');
    expect(new Set(stamps)).toEqual(new Set(STAMPS_WITH_LIVE_ROW));
  });

  it('flags a room item the gate held back only for its unit, and gives no unit advice', () => {
    const mismatch = alone(
      catalogRow(
        MATCHED,
        { suggested_inventory_item_id: null, reason: 'unit_mismatch' },
        { monitoring_config_revision: area, room_capture_epoch: EPOCH },
      ),
    );
    expect(mismatch.issues).toEqual([PREDATES_STARTING_STOCK]);
    expect(
      unitAdvice(mismatch, [{ id: CHOICE.toLowerCase(), name: 'Soap', unit: 'each' }]),
    ).toBeNull();
  });

  it('leaves a reading captured after the count, and a room never counted, as they were', () => {
    const current = alone(
      catalogRow(NOT_ON_LIST, null, {
        monitoring_config_revision: `${area}:stock:${EPOCH}`,
        room_capture_epoch: EPOCH,
      }),
    );
    expect(current.issues).toEqual([]);
    expect(addFromReadingOffer(current)).not.toBeNull();
    const uncounted = alone(catalogRow(NOT_ON_LIST, null, { monitoring_config_revision: area }));
    expect(uncounted.issues).toEqual([]);
  });

  it('says nothing more when the room itself is gone', () => {
    const [review] = buildPendingInferenceReviews([
      catalogRow(NOT_ON_LIST, null, {
        room_id: null,
        room_name: null,
        monitoring_config_revision: area,
        room_capture_epoch: EPOCH,
      }),
    ]);
    expect(review?.issues).not.toContain(PREDATES_STARTING_STOCK);
  });
});

describe('readingItemIds', () => {
  const A = '11111111-1111-4111-8111-111111111111';
  const B = '22222222-2222-4222-8222-222222222222';
  const C = '33333333-3333-4333-8333-333333333333';

  it('names every item a waiting reading is tied to, once each', () => {
    expect(
      readingItemIds({
        summary: {
          catalog_selection: { status: 'matched', inventory_item_id: A.toUpperCase() },
          catalog_suggestion: { suggested_inventory_item_id: B },
        },
        pending_deltas: [
          { inventory_item_id: A, quantity_delta: -1 },
          { suggested_inventory_item_id: C, quantity_delta: 1 },
        ],
      }).sort(),
    ).toEqual([A, B, C].sort());
  });

  it('ignores a camera choice that was not a match', () => {
    expect(
      readingItemIds({
        summary: { catalog_selection: { status: 'uncertain', inventory_item_id: A } },
        pending_deltas: [],
      }),
    ).toEqual([]);
  });

  it('names nothing for a reading the camera tied to no listed item', () => {
    expect(readingItemIds({ summary: null, pending_deltas: null })).toEqual([]);
    expect(
      readingItemIds({
        summary: { contract: 'semantic-v1' },
        pending_deltas: [{ quantity_delta: 1 }],
      }),
    ).toEqual([]);
  });
});
