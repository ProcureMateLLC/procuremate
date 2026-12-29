import { describe, expect, it } from 'vitest';
import {
  buildPendingInferenceReviews,
  type PendingInferenceReview,
  type ReviewDelta,
} from '@/lib/inventory/pending-inference';
import {
  CHECK_COUNT_BEFORE_CONFIRMING,
  inferenceReviewGuidance,
  PREDATES_STARTING_STOCK,
} from '@/lib/review/guidance';
import {
  buildMobileReviewPage,
  inferenceReviewToMobile,
  reviewQuestion,
  webcamEventToMobile,
  type WebcamReviewEvent,
} from '../review';

/** The web's own words (`QuestionCard`, agent-detections-panel.tsx), verbatim. */
const NO_SUGGESTION_QUESTION =
  'Someone took something from this shelf and the camera could not tell what it was.';

function delta(overrides: Partial<ReviewDelta>): ReviewDelta {
  return {
    sourceIndex: 0,
    inventoryItemId: null,
    suggestedInventoryItemId: null,
    label: 'Item',
    signedQuantity: 1,
    confidence: 0.5,
    unitName: null,
    packaging: null,
    matchScore: null,
    ambiguous: false,
    needsItemChoice: false,
    directionConflict: false,
    ...overrides,
  };
}

function review(overrides: Partial<PendingInferenceReview>): PendingInferenceReview {
  return {
    resultId: 'res-1',
    cameraId: 'cam-1',
    cameraLabel: 'Back room',
    roomId: 'room-1',
    roomName: 'Supply',
    capturedAt: '2026-09-01T10:00:00.000Z',
    thumbnailUrl: 'https://example.com/thumb.jpg',
    thumbnailPath: 'org/thumb.jpg',
    deltas: [],
    issues: [],
    activityNote: null,
    localEvidence: null,
    unidentified: false,
    reviewContext: null,
    catalogStatus: null,
    cameraProduct: null,
    catalogChoiceId: null,
    catalogStampReason: null,
    receivedAt: null,
    sameProductPending: false,
    oneTapSettlesAt: null,
    countUnchecked: false,
    ...overrides,
  };
}

const resolvedDelta = delta({
  sourceIndex: 0,
  inventoryItemId: 'item-1',
  label: 'Nitrile gloves',
  signedQuantity: -2,
  confidence: 0.92,
});

function semanticReview({
  checked = false,
  reason = 'semantic_policy_not_accepted',
  thumbnailUrl = null,
  direction = 'taken',
}: {
  checked?: boolean;
  reason?: string;
  thumbnailUrl?: string | null;
  direction?: 'taken' | 'added';
} = {}): PendingInferenceReview {
  return buildPendingInferenceReviews([
    {
      id: 'res-1',
      camera_id: 'cam-1',
      captured_at: '2026-09-01T10:00:00.000Z',
      thumbnail_url: thumbnailUrl,
      thumbnail_path: thumbnailUrl ? 'org/thumb.jpg' : null,
      camera_label: 'Back room',
      room_id: 'room-1',
      room_name: 'Supply',
      pending_deltas: [
        {
          source_index: 7,
          suggested_inventory_item_id: 'item-1',
          class_name: 'Nitrile gloves',
          quantity: direction === 'taken' ? -2 : 2,
          confidence: 0.92,
        },
      ],
      summary: {
        contract: 'semantic-v1',
        event_type: 'product_change',
        review_reason: reason,
        semantic: {
          product: {
            name: 'Nitrile gloves',
            brand: '',
            variant: '',
            size: '',
            package_type: 'box',
          },
          quantity: 2,
          quantity_basis: 'package_count',
          direction,
        },
        catalog_selection: {
          contract: 'room-catalog-v1',
          snapshot_id: `sha256:${'a'.repeat(64)}`,
          status: 'matched',
          inventory_item_id: 'item-1',
        },
        review: { item_name: 'Nitrile gloves', quantity: 2, direction },
        ...(checked
          ? {
              quantity_evidence: {
                kind: 'individual',
                packages_moved: 2,
                units_per_package: 1,
                label_text: '',
                before: null,
                after: null,
              },
            }
          : {}),
      },
    },
  ])[0]!;
}

describe('inferenceReviewToMobile — unchecked semantic counts', () => {
  it.each([
    [null, 'taken', 'remove', 'taken'],
    ['https://example.com/thumb.jpg', 'added', 'add', 'put back'],
  ] as const)(
    'asks how many while preserving the item and source for %s / %s',
    (thumbnailUrl, direction, mobileDirection, words) => {
      const result = inferenceReviewToMobile(semanticReview({ thumbnailUrl, direction }));

      expect(result.question).toBe(
        `The camera saw Nitrile gloves ${words} but could not count them. Check the shelf and set how many before you confirm.`,
      );
      expect(result.changes).toEqual([
        {
          changeIndex: 7,
          kind: 'delta',
          inventoryItemId: null,
          suggestedItemId: 'item-1',
          itemName: 'Nitrile gloves',
          quantity: 0,
          direction: mobileDirection,
          confidence: 0,
          ambiguous: false,
          willApply: false,
          needsItemChoice: false,
        },
      ]);
      expect(result).not.toHaveProperty('countUnchecked');
      expect(result.changes[0]).not.toHaveProperty('countUnchecked');
    },
  );

  it('keeps blocking setup guidance ahead of the how-many question', () => {
    const result = inferenceReviewToMobile(semanticReview({ reason: 'semantic_evidence_invalid' }));
    expect(result.question).toBe(
      'The camera did not provide enough reliable information to change stock. Check camera setup',
    );
    expect(result.changes[0]).toMatchObject({ quantity: 0, confidence: 0, willApply: false });
  });

  it('keeps a checked count and its confirmable guidance', () => {
    const result = inferenceReviewToMobile(semanticReview({ checked: true }));
    expect(result.question).toBe(
      `This camera reading is waiting for a person to confirm what was taken or added. ${CHECK_COUNT_BEFORE_CONFIRMING}`,
    );
    expect(result.changes[0]).toMatchObject({
      changeIndex: 7,
      suggestedItemId: 'item-1',
      quantity: -2,
      direction: 'remove',
      confidence: 0.92,
      willApply: true,
    });
  });
});

describe('inferenceReviewToMobile — photo-backed', () => {
  it('maps a two-delta review: signed quantity, sign-derived direction, and a suggestion counts as an item', () => {
    const photoReview = review({
      deltas: [
        resolvedDelta,
        delta({
          sourceIndex: 1,
          inventoryItemId: null,
          suggestedInventoryItemId: 'item-2',
          label: 'Paper towels',
          signedQuantity: 5,
          confidence: 0.4,
          packaging: '1 case = 12 rolls',
          matchScore: 0.3,
          ambiguous: true,
          needsItemChoice: true,
        }),
      ],
      issues: [],
    });

    const result = inferenceReviewToMobile(photoReview);

    expect(result.id).toBe('res-1');
    expect(result.source).toBe('inference_result');
    expect(result.cameraLabel).toBe('Back room');
    expect(result.imageUrl).toBe('https://example.com/thumb.jpg');
    // Two deltas is not one proposal to confirm, so the card asks — with the
    // web's own sentence.
    expect(result.question).toBe(NO_SUGGESTION_QUESTION);
    expect(result.issues).toEqual([]);
    expect(result.changes).toHaveLength(2);
    expect(result.changes[0]).toMatchObject({
      changeIndex: 0,
      kind: 'delta',
      inventoryItemId: 'item-1',
      suggestedItemId: null,
      quantity: -2,
      direction: 'remove',
      needsItemChoice: false,
      ambiguous: false,
      willApply: true,
    });
    // A suggested item is enough for a one-tap confirm (the phone sends the
    // suggestion), so the change does not ask a person to name it.
    expect(result.changes[1]).toMatchObject({
      changeIndex: 1,
      kind: 'delta',
      inventoryItemId: null,
      suggestedItemId: 'item-2',
      quantity: 5,
      direction: 'add',
      needsItemChoice: false,
      ambiguous: true,
      willApply: true,
    });
  });

  it('asks for an item only when neither a resolved nor a suggested item exists', () => {
    const result = inferenceReviewToMobile(
      review({
        deltas: [
          resolvedDelta,
          delta({ sourceIndex: 1, inventoryItemId: null, suggestedInventoryItemId: null }),
        ],
      }),
    );

    expect(result.changes[1]).toMatchObject({
      inventoryItemId: null,
      suggestedItemId: null,
      needsItemChoice: true,
      willApply: false,
    });
  });

  it('never applies a delta when the review carries an open issue, even a resolved one', () => {
    const withIssue = review({
      deltas: [resolvedDelta],
      issues: ['The room captured with this detection is no longer available.'],
    });

    const result = inferenceReviewToMobile(withIssue);

    expect(result.changes[0]?.willApply).toBe(false);
  });

  it('asks no question when the camera has exactly one proposal it can confirm', () => {
    expect(inferenceReviewToMobile(review({ deltas: [resolvedDelta] })).question).toBeNull();
    expect(
      inferenceReviewToMobile(
        review({ deltas: [delta({ inventoryItemId: null, suggestedInventoryItemId: 'item-2' })] }),
      ).question,
    ).toBeNull();
  });

  it('carries the agent note as the question when the deltas were all unresolved', () => {
    const result = inferenceReviewToMobile(
      review({ activityNote: 'Someone reached in and the camera lost track', deltas: [] }),
    );

    expect(result.question).toBe('Someone reached in and the camera lost track');
    expect(result.changes).toEqual([]);
  });

  it('falls back to the web sentence when there is no note and no single proposal', () => {
    // No deltas at all, and no note either.
    expect(inferenceReviewToMobile(review({ deltas: [] })).question).toBe(NO_SUGGESTION_QUESTION);
    // One delta, but it names no item.
    expect(
      inferenceReviewToMobile(
        review({ deltas: [delta({ inventoryItemId: null, suggestedInventoryItemId: null })] }),
      ).question,
    ).toBe(NO_SUGGESTION_QUESTION);
    // One confirmable delta, but an open issue blocks the proposal.
    expect(
      inferenceReviewToMobile(review({ deltas: [resolvedDelta], issues: ['Room gone'] })).question,
    ).toBe(NO_SUGGESTION_QUESTION);
    // The note wins over the fallback whenever the agent left one.
    expect(
      inferenceReviewToMobile(review({ deltas: [], activityNote: 'The shelf was blocked' }))
        .question,
    ).toBe('The shelf was blocked');
  });

  it('does not surface local evidence — the phone cannot reach the facility machine', () => {
    const plain = review({ deltas: [resolvedDelta] });
    const withEvidence = review({
      deltas: [resolvedDelta],
      localEvidence: { agentId: 'helper-1', requestId: 'req-1', pairs: 2 },
    });

    const result = inferenceReviewToMobile(withEvidence);

    expect(result).not.toHaveProperty('localEvidence');
    expect(result).toEqual(inferenceReviewToMobile(plain));
  });
});

describe('inferenceReviewToMobile — current room targets', () => {
  const observed = review({
    thumbnailUrl: null,
    reviewContext: {
      contract: 'semantic-v1',
      itemName: 'ACME Rice',
      quantity: 3,
      direction: 'remove',
    },
    deltas: [delta({ suggestedInventoryItemId: 'item-1', label: 'ACME Rice', signedQuantity: -3 })],
  });

  it('names the actual target separately from the camera reading without changing the wire', () => {
    const targets = new Map([['item-1', { name: 'Pantry rice bags', roomId: 'room-1' }]]);
    const before = inferenceReviewToMobile(observed);
    const item = inferenceReviewToMobile(observed, targets);
    expect(item.changes[0]).toEqual({
      ...before.changes[0],
      itemName: 'Pantry rice bags',
    });
    expect(item.question).toBe('Camera read: ACME Rice');
    expect(Object.keys(item)).toEqual(Object.keys(before));
    expect(Object.keys(item.changes[0]!)).toEqual(Object.keys(before.changes[0]!));
    expect(observed.deltas[0]?.label).toBe('ACME Rice');
    expect(observed.reviewContext?.itemName).toBe('ACME Rice');
  });

  it.each(['missing', 'moved', 'room_missing'])(
    'requires a new item choice for a %s target',
    (state) => {
      const targets =
        state === 'missing'
          ? new Map()
          : new Map([
              [
                'item-1',
                { name: 'Pantry rice bags', roomId: state === 'moved' ? 'room-2' : 'room-1' },
              ],
            ]);
      const item = inferenceReviewToMobile(
        { ...observed, roomId: state === 'room_missing' ? null : observed.roomId },
        targets,
      );
      expect(item.changes[0]).toMatchObject({
        inventoryItemId: null,
        suggestedItemId: null,
        itemName: 'ACME Rice',
        quantity: -3,
        direction: 'remove',
        needsItemChoice: true,
        willApply: false,
      });
      expect(item.question).toBe(NO_SUGGESTION_QUESTION);
    },
  );

  it('applies the same current-target check to resolved legacy deltas', () => {
    const item = inferenceReviewToMobile(review({ deltas: [resolvedDelta] }), new Map());
    expect(item.changes[0]).toMatchObject({
      inventoryItemId: null,
      suggestedItemId: null,
      needsItemChoice: true,
      willApply: false,
    });
  });

  it('keeps guidance and includes the observed label only when it differs', () => {
    const withGuidance = {
      ...observed,
      guidance: {
        message: 'Please review.',
        action: 'Check the item.',
        href: '/inventory' as const,
        blocksApproval: false,
      },
    };
    expect(
      inferenceReviewToMobile(
        withGuidance,
        new Map([['item-1', { name: 'Pantry rice bags', roomId: 'room-1' }]]),
      ).question,
    ).toBe('Please review. Check the item. Camera read: ACME Rice');
    expect(
      inferenceReviewToMobile(
        observed,
        new Map([['item-1', { name: 'ACME Rice', roomId: 'room-1' }]]),
      ).question,
    ).toBeNull();
  });
});

describe('inferenceReviewToMobile — recorded since the camera saw it', () => {
  const soap = review({
    thumbnailUrl: null,
    capturedAt: '2026-10-21T10:00:00.000Z',
    receivedAt: '2026-10-21T10:00:04.000Z',
    deltas: [delta({ suggestedInventoryItemId: 'item-1', label: 'Soap', signedQuantity: 24 })],
  });
  const targets = new Map([['item-1', { name: 'Soap', roomId: 'room-1', quantityOnHand: 30 }]]);

  it('says what was recorded in the question, with the phone’s own close, and still lets the person confirm', () => {
    const item = inferenceReviewToMobile(
      {
        ...soap,
        sinceReading: {
          entries: [
            {
              inventoryItemId: 'item-1',
              delta: 24,
              source: 'vendor_delivery',
              transfer: false,
              at: '2026-10-21T10:20:00.000Z',
              actor: 'Ana',
            },
          ],
          total: 1,
        },
      },
      targets,
    );
    expect(item.question).toContain(
      'Recorded since the camera saw this: +24 delivered 20 min later by Ana. If this is the same stock, tap Dismiss.',
    );
    expect(item.issues).toEqual([]);
    expect(item.changes[0]).toMatchObject({ suggestedItemId: 'item-1', willApply: true });
    expect(Object.keys(item)).toEqual(Object.keys(inferenceReviewToMobile(soap, targets)));
  });

  it('adds nothing when nothing was recorded', () => {
    const item = inferenceReviewToMobile(
      { ...soap, sinceReading: { entries: [], total: 0 } },
      targets,
    );
    expect(item.question ?? '').not.toContain('Recorded since');
    expect(item).toEqual(inferenceReviewToMobile(soap, targets));
  });
});

describe('inferenceReviewToMobile — item-specific review holds', () => {
  const observed = () =>
    review({
      thumbnailUrl: null,
      reviewContext: {
        contract: 'semantic-v1',
        itemName: 'Soap',
        quantity: 1,
        direction: 'remove',
      },
      deltas: [delta({ suggestedInventoryItemId: 'item-1', label: 'Soap', signedQuantity: -1 })],
      catalogChoiceId: 'item-1',
      quantityEvidence: {
        kind: 'individual',
        packages_moved: 1,
        units_per_package: 1,
        label_text: '',
        before: 4,
        after: 3,
      },
    });

  it.each(['resolved', 'suggested'])(
    'clears only a superseded %s target without blocking other item choices',
    (kind) => {
      const held = observed();
      if (kind === 'resolved') {
        held.deltas[0]!.inventoryItemId = 'item-1';
        held.deltas[0]!.suggestedInventoryItemId = null;
      }
      held.holds = [{ inventoryItemId: 'ITEM-1', kind: 'superseded', blockingResultId: null }];
      const item = inferenceReviewToMobile(held);
      expect(item.question).toContain(
        'Soap’s count was changed after the camera saw this, so this reading can’t be added. If the count is right, choose Nothing changed. If it isn’t, count Soap now.',
      );
      expect(item.issues).toEqual([]);
      expect(item.changes[0]).toMatchObject({
        inventoryItemId: null,
        suggestedItemId: null,
        needsItemChoice: true,
        willApply: false,
      });
      expect(held.deltas[0]!.inventoryItemId ?? held.deltas[0]!.suggestedInventoryItemId).toBe(
        'item-1',
      );
    },
  );

  it('keeps an earlier-waiting change confirmable and puts its sentence only in the question', () => {
    const held = observed();
    const before = inferenceReviewToMobile(held);
    held.holds = [
      { inventoryItemId: 'item-1', kind: 'earlier_waiting', blockingResultId: 'earlier' },
    ];
    const item = inferenceReviewToMobile(held);
    expect(item.question).toContain(
      'An earlier reading of Soap is waiting. Answer that one first.',
    );
    expect(item.issues).toEqual([]);
    expect(item.changes).toEqual(before.changes);
    expect(item.changes[0]!.willApply).toBe(true);
  });

  it('keeps another target available when only the catalog choice is superseded', () => {
    const held = observed();
    held.deltas = [delta({ inventoryItemId: 'item-2', label: 'Rice' })];
    const targets = new Map([
      ['item-1', { name: 'Soap', roomId: 'room-1' }],
      ['item-2', { name: 'Rice', roomId: 'room-1' }],
    ]);
    const before = inferenceReviewToMobile(held, targets);
    held.holds = [{ inventoryItemId: 'item-1', kind: 'superseded', blockingResultId: null }];
    const item = inferenceReviewToMobile(held, targets);
    expect(item.question).toContain('Soap’s count was changed');
    expect(item.issues).toEqual([]);
    expect(item.changes).toEqual(before.changes);
    expect(item.changes[0]!.willApply).toBe(true);
  });

  it('adds each hold sentence and preserves malformed issues separately', () => {
    const held = observed();
    held.issues = ['Existing issue'];
    held.holds = [
      { inventoryItemId: 'item-1', kind: 'superseded', blockingResultId: null },
      { inventoryItemId: 'item-2', kind: 'earlier_waiting', blockingResultId: 'earlier' },
    ];
    const item = inferenceReviewToMobile(
      held,
      new Map([
        ['item-1', { name: 'Soap', roomId: 'room-1' }],
        ['item-2', { name: 'Rice', roomId: 'room-1' }],
      ]),
    );
    expect(item.question).toContain('Soap’s count was changed');
    expect(item.question).toContain(
      'An earlier reading of Rice is waiting. Answer that one first.',
    );
    expect(item.issues).toEqual(['Existing issue']);
  });

  it('explains a shelf/room difference using the current item name without blocking confirmation', () => {
    const item = inferenceReviewToMobile(
      observed(),
      new Map([['item-1', { name: 'Hand soap', roomId: 'room-1', quantityOnHand: 7 }]]),
    );
    expect(item.question).toContain(
      'The camera counted 4 on the shelf before this; Hand soap’s count is 7.',
    );
    expect(item.issues).toEqual([]);
    expect(item.changes[0]!.willApply).toBe(true);
  });

  it.each(['equal', 'uncounted', 'other_item', 'moved'])(
    'omits shelf-count advice for %s',
    (state) => {
      const input = observed();
      if (state === 'uncounted') input.quantityEvidence = null;
      if (state === 'other_item') input.catalogChoiceId = 'item-2';
      const item = inferenceReviewToMobile(
        input,
        new Map([
          [
            'item-1',
            {
              name: 'Soap',
              roomId: state === 'moved' ? 'other-room' : 'room-1',
              quantityOnHand: state === 'equal' ? 4 : 7,
            },
          ],
        ]),
      );
      expect(item.question ?? '').not.toContain('The camera counted');
    },
  );
});

describe('inferenceReviewToMobile — the check-the-count sentence (PM-601)', () => {
  // Installed handhelds parse this item with a `.strict()` schema, so the
  // sentence may only ride the existing `question` string.
  const ITEM_KEYS = [
    'id',
    'source',
    'capturedAt',
    'cameraLabel',
    'roomId',
    'roomName',
    'imageUrl',
    'question',
    'issues',
    'changes',
  ];
  const CHANGE_KEYS = [
    'changeIndex',
    'kind',
    'inventoryItemId',
    'suggestedItemId',
    'itemName',
    'quantity',
    'direction',
    'confidence',
    'ambiguous',
    'willApply',
    'needsItemChoice',
  ];

  it.each([
    'semantic_policy_not_accepted',
    'product_identity_ambiguous',
    'product_identity_unreviewed',
    'product_size_unreadable',
  ])('asks %s to check the count through the existing question only', (reason) => {
    const guidance = inferenceReviewGuidance({ review_reason: reason })!;
    const item = inferenceReviewToMobile(
      review({
        thumbnailUrl: null,
        guidance,
        reviewContext: {
          contract: 'semantic-v1',
          itemName: 'ACME Rice',
          quantity: 2,
          direction: 'remove',
        },
        deltas: [
          delta({ suggestedInventoryItemId: 'item-1', label: 'ACME Rice', signedQuantity: -2 }),
        ],
      }),
    );
    expect(item.question).toBe(`${guidance.message} ${CHECK_COUNT_BEFORE_CONFIRMING}`);
    expect(Object.keys(item)).toEqual(ITEM_KEYS);
    expect(Object.keys(item.changes[0]!)).toEqual(CHANGE_KEYS);
  });

  it('carries a reading the last shelf count includes in issues, with nothing to apply', () => {
    const epoch = '9b2f4a1e-5c3d-4e6f-8a7b-0c1d2e3f4a5b';
    const [card] = buildPendingInferenceReviews([
      {
        id: 'res-1',
        camera_id: 'cam-1',
        captured_at: '2026-09-01T10:00:00.000Z',
        thumbnail_url: null,
        thumbnail_path: null,
        camera_label: 'Back room',
        room_id: 'room-1',
        room_name: 'Supply',
        monitoring_config_revision: 'monitoring-v1:room-1:0:0:500000000:500000000',
        room_capture_epoch: epoch,
        pending_deltas: [
          {
            source_index: 0,
            suggested_inventory_item_id: 'item-1',
            class_name: 'Soap',
            quantity: -1,
          },
        ],
        summary: { contract: 'semantic-v1', review_reason: 'semantic_policy_not_accepted' },
      },
    ]);
    const item = inferenceReviewToMobile(card!);
    expect(item.issues).toEqual([PREDATES_STARTING_STOCK]);
    expect(item.changes.every((change) => !change.willApply)).toBe(true);
    expect(Object.keys(item)).toEqual(ITEM_KEYS);
    expect(Object.keys(item.changes[0]!)).toEqual(CHANGE_KEYS);
  });

  it('leaves a question card without guidance asking only its own note', () => {
    const item = inferenceReviewToMobile(
      review({ activityNote: 'Someone reached in and the camera lost track', deltas: [] }),
    );
    expect(item.question).toBe('Someone reached in and the camera lost track');
    expect(Object.keys(item)).toEqual(ITEM_KEYS);
  });
});

describe('inferenceReviewToMobile — text-v1', () => {
  const textReview = review({
    thumbnailUrl: null,
    thumbnailPath: null,
    roomName: 'Supply',
    activityNote: 'Something left the shelf',
    reviewContext: { contract: 'text-v1', itemName: null, quantity: 3, direction: 'remove' },
  });

  it('has no image, a plain-sentence question, and one synthetic change needing an item', () => {
    const result = inferenceReviewToMobile(textReview);

    expect(result.imageUrl).toBeNull();
    expect(result.question).toBe('Something left the shelf — 3 taken from Supply. What was it?');
    expect(result.changes).toHaveLength(1);
    // No delta behind the question: nothing to confirm in place, so the change
    // carries no item and the phone can only name one (`source_index: null`).
    expect(result.changes[0]).toMatchObject({
      changeIndex: 0,
      inventoryItemId: null,
      suggestedItemId: null,
      needsItemChoice: true,
      willApply: false,
      direction: 'remove',
      quantity: -3,
    });
  });

  it('signs the quantity positive and leaves direction null when direction is the question', () => {
    const result = inferenceReviewToMobile(
      review({
        thumbnailUrl: null,
        reviewContext: { contract: 'text-v1', itemName: null, quantity: 3, direction: null },
      }),
    );

    expect(result.changes[0]).toMatchObject({ quantity: 3, direction: null });
  });

  it('keeps the known name as the label but still asks for the item when no delta names one', () => {
    const knownNameReview = review({
      thumbnailUrl: null,
      roomName: 'Supply',
      reviewContext: {
        contract: 'text-v1',
        itemName: 'Nitrile gloves',
        quantity: 3,
        direction: 'remove',
      },
    });

    expect(reviewQuestion(knownNameReview)).toBe('Was it 3 Nitrile gloves taken from Supply?');
    const result = inferenceReviewToMobile(knownNameReview);
    // A name is not an id: without one there is nothing to confirm with.
    expect(result.changes[0]).toMatchObject({
      itemName: 'Nitrile gloves',
      inventoryItemId: null,
      suggestedItemId: null,
      needsItemChoice: true,
      direction: 'remove',
      quantity: -3,
    });
  });

  /**
   * What a `confident_change` row actually yields: the ingest writes no
   * `review` block, so `extractTextReviewContext` falls back to "both unknown,
   * quantity 1" — while the gate's one delta holds the facts the web confirms.
   */
  const confidentChangeContext = {
    contract: 'text-v1' as const,
    itemName: null,
    quantity: 1,
    direction: null,
  };

  it('builds the change from the one usable delta, not the placeholder context, so a one-tap confirm posts what the camera saw', () => {
    const result = inferenceReviewToMobile(
      review({
        thumbnailUrl: null,
        thumbnailPath: null,
        roomName: 'Supply',
        reviewContext: confidentChangeContext,
        deltas: [
          delta({
            sourceIndex: 0,
            inventoryItemId: 'item-9',
            suggestedInventoryItemId: null,
            label: 'Nitrile gloves',
            signedQuantity: -3,
            confidence: 0.9,
          }),
        ],
      }),
    );

    // The web asks no question of this row — it leads with the proposal.
    expect(result.question).toBeNull();
    expect(result.changes).toHaveLength(1);
    expect(result.changes[0]).toMatchObject({
      changeIndex: 0,
      inventoryItemId: 'item-9',
      suggestedItemId: null,
      itemName: 'Nitrile gloves',
      quantity: -3,
      direction: 'remove',
      confidence: 0.9,
      ambiguous: false,
      needsItemChoice: false,
      willApply: true,
    });
  });

  it('confirms through the suggestion when the one delta carries only that', () => {
    const result = inferenceReviewToMobile(
      review({
        thumbnailUrl: null,
        thumbnailPath: null,
        reviewContext: confidentChangeContext,
        deltas: [
          delta({
            sourceIndex: 2,
            inventoryItemId: null,
            suggestedInventoryItemId: 'item-2',
            label: 'Paper towels',
            signedQuantity: 4,
            confidence: 0.6,
            ambiguous: true,
          }),
        ],
      }),
    );

    expect(result.question).toBeNull();
    expect(result.changes[0]).toMatchObject({
      changeIndex: 2,
      inventoryItemId: null,
      suggestedItemId: 'item-2',
      itemName: 'Paper towels',
      quantity: 4,
      direction: 'add',
      confidence: 0.6,
      ambiguous: true,
      needsItemChoice: false,
      willApply: true,
    });
  });

  it('asks the web sentence, and for the item, when the one delta names none', () => {
    const result = inferenceReviewToMobile(
      review({
        thumbnailUrl: null,
        thumbnailPath: null,
        reviewContext: confidentChangeContext,
        deltas: [
          delta({
            sourceIndex: 2,
            inventoryItemId: null,
            suggestedInventoryItemId: null,
            label: 'Nitrile gloves',
            signedQuantity: -3,
          }),
        ],
      }),
    );

    // No proposal to confirm, so the web's QuestionCard falls back to its
    // stock sentence — and so does the phone.
    expect(result.question).toBe(NO_SUGGESTION_QUESTION);
    expect(result.changes[0]).toMatchObject({
      changeIndex: 2,
      inventoryItemId: null,
      suggestedItemId: null,
      itemName: 'Nitrile gloves',
      quantity: -3,
      direction: 'remove',
      needsItemChoice: true,
      willApply: false,
    });
  });

  it('lets the agent note win as the question even when a proposal rides the change', () => {
    const result = inferenceReviewToMobile(
      review({
        thumbnailUrl: null,
        thumbnailPath: null,
        activityNote: 'Someone reached in and the camera lost track',
        reviewContext: confidentChangeContext,
        deltas: [delta({ sourceIndex: 0, inventoryItemId: 'item-1', signedQuantity: -1 })],
      }),
    );

    expect(result.question).toBe('Someone reached in and the camera lost track');
    expect(result.changes[0]).toMatchObject({ inventoryItemId: 'item-1', needsItemChoice: false });
  });

  it('keeps the synthetic change and the context question when more than one usable delta sits behind it', () => {
    const result = inferenceReviewToMobile(
      review({
        thumbnailUrl: null,
        thumbnailPath: null,
        roomName: 'Supply',
        reviewContext: {
          contract: 'text-v1',
          itemName: 'Nitrile gloves',
          quantity: 3,
          direction: 'remove',
        },
        deltas: [
          delta({ sourceIndex: 0, inventoryItemId: 'item-1' }),
          delta({ sourceIndex: 1, inventoryItemId: 'item-2' }),
        ],
      }),
    );

    expect(result.question).toBe('Was it 3 Nitrile gloves taken from Supply?');
    expect(result.changes).toHaveLength(1);
    expect(result.changes[0]).toMatchObject({
      changeIndex: 0,
      inventoryItemId: null,
      suggestedItemId: null,
      itemName: 'Nitrile gloves',
      quantity: -3,
      direction: 'remove',
      needsItemChoice: true,
      willApply: false,
    });
  });

  it('never applies the text-v1 change when the review carries an issue, and asks instead of proposing', () => {
    const result = inferenceReviewToMobile(
      review({
        thumbnailUrl: null,
        thumbnailPath: null,
        reviewContext: confidentChangeContext,
        deltas: [delta({ sourceIndex: 0, inventoryItemId: 'item-1', signedQuantity: -3 })],
        issues: ['The room captured with this detection is no longer available.'],
      }),
    );

    // An open issue blocks the proposal on the web too, so the card asks.
    expect(result.question).toBe(NO_SUGGESTION_QUESTION);
    expect(result.changes[0]).toMatchObject({
      inventoryItemId: 'item-1',
      quantity: -3,
      needsItemChoice: false,
      willApply: false,
    });
  });
});

describe('reviewQuestion', () => {
  it('returns null for a photo-backed review', () => {
    expect(reviewQuestion(review({}))).toBeNull();
  });
});

describe('webcamEventToMobile', () => {
  const event: WebcamReviewEvent = {
    id: 'evt-1',
    cameraId: 'cam-3',
    cameraLabel: null,
    roomId: 'room-3',
    roomName: 'Kitchen',
    triggeredAt: '2026-09-01T08:00:00.000Z',
    snapshotUrl: 'https://example.com/snap.jpg',
    detections: [
      { index: 0, inventoryItemId: 'item-3', itemName: 'Bleach', quantity: -1, confidence: 0.9 },
      { index: 1, inventoryItemId: null, itemName: null, quantity: 2, confidence: 0.5 },
    ],
  };

  it('maps camera_event detections with sign-derived direction and a Camera fallback label', () => {
    const result = webcamEventToMobile(event);

    expect(result.id).toBe('evt-1');
    expect(result.source).toBe('camera_event');
    expect(result.cameraLabel).toBe('Camera');
    expect(result.imageUrl).toBe('https://example.com/snap.jpg');
    expect(result.question).toBeNull();
    expect(result.issues).toEqual([]);
    expect(result.changes[0]).toMatchObject({
      changeIndex: 0,
      kind: 'delta',
      itemName: 'Bleach',
      quantity: -1,
      direction: 'remove',
      needsItemChoice: false,
      willApply: true,
    });
    // A webcam detection never carries a suggestion, so an unnamed one is the
    // reviewer's to name — the same rule as the inference side.
    expect(result.changes[1]).toMatchObject({
      changeIndex: 1,
      kind: 'delta',
      itemName: 'Unidentified item',
      suggestedItemId: null,
      quantity: 2,
      direction: 'add',
      needsItemChoice: true,
      willApply: false,
    });
  });
});

describe('buildMobileReviewPage', () => {
  const older = review({ resultId: 'res-old', capturedAt: '2026-09-01T07:00:00.000Z' });
  const newer = review({ resultId: 'res-new', capturedAt: '2026-09-01T11:00:00.000Z' });
  const webcamMid: WebcamReviewEvent = {
    id: 'evt-mid',
    cameraId: 'cam-3',
    cameraLabel: 'Kitchen cam',
    roomId: 'room-3',
    roomName: 'Kitchen',
    triggeredAt: '2026-09-01T09:30:00.000Z',
    snapshotUrl: 'https://example.com/snap-mid.jpg',
    detections: [],
  };

  it('merges both sources oldest first by capture time and totals inference + webcam', () => {
    const page = buildMobileReviewPage({
      inference: [older, newer],
      webcam: [webcamMid],
      webcamTotal: 1,
      page: 1,
      pageSize: 20,
      total: 2,
      mayHaveMore: false,
    });

    expect(page.items.map((i) => i.id)).toEqual(['res-old', 'evt-mid', 'res-new']);
    expect(page.total).toBe(3);
    expect(page.nextCursor).toBeNull();
  });

  it('carries both streams on a later page and keeps the head-count total', () => {
    // Both streams are paged with the same page/pageSize, so page 2 carries
    // its slice of each; the total is the callers' counts, not this page's.
    const page = buildMobileReviewPage({
      inference: [older],
      webcam: [webcamMid],
      webcamTotal: 11,
      page: 2,
      pageSize: 10,
      total: 11,
      mayHaveMore: false,
    });

    expect(page.items.map((i) => i.id)).toEqual(['res-old', 'evt-mid']);
    expect(page.total).toBe(22);
    expect(page.nextCursor).toBeNull();
  });

  it('carries a cursor when either stream has rows past this page, or a page was full', () => {
    const fromInferenceMath = buildMobileReviewPage({
      inference: [],
      webcam: [],
      webcamTotal: 0,
      page: 1,
      pageSize: 1,
      total: 5,
      mayHaveMore: false,
    });
    expect(fromInferenceMath.nextCursor).toBe('2');

    const fromWebcamMath = buildMobileReviewPage({
      inference: [],
      webcam: [],
      webcamTotal: 5,
      page: 1,
      pageSize: 1,
      total: 0,
      mayHaveMore: false,
    });
    expect(fromWebcamMath.nextCursor).toBe('2');

    const fromFlag = buildMobileReviewPage({
      inference: [],
      webcam: [],
      webcamTotal: 0,
      page: 3,
      pageSize: 100,
      total: 1,
      mayHaveMore: true,
    });
    expect(fromFlag.nextCursor).toBe('4');
  });

  it('ends the feed only when both streams are exhausted', () => {
    const page = buildMobileReviewPage({
      inference: [older],
      webcam: [webcamMid],
      webcamTotal: 4,
      page: 2,
      pageSize: 2,
      total: 3,
      mayHaveMore: false,
    });

    expect(page.nextCursor).toBeNull();
  });
});

it('does not extend the installed review payload with web settlement metadata', () => {
  const result = inferenceReviewToMobile(review({ oneTapSettlesAt: '2026-10-19T12:03:00Z' }));
  expect(JSON.stringify(result)).not.toMatch(/oneTapSettlesAt|addedSince/);
});
