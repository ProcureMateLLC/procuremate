import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  CHECK_COUNT_BEFORE_CONFIRMING,
  EARLIER_READING_FIRST,
  NO_REVIEW_PICTURES,
  PREDATES_STARTING_STOCK,
  REMOVAL_EXCEEDS_STOCK,
  SUPERSEDED_BY_COUNT,
  holdSentence,
  inferenceReviewGuidance,
} from '../guidance';
import { buildPendingInferenceReviews } from '@/lib/inventory/pending-inference';
import { inferenceReviewToMobile } from '@/lib/mobile/review';

describe('refusals answered by counting the item', () => {
  it('says the room holds fewer, and one step that works', () => {
    expect(REMOVAL_EXCEEDS_STOCK).toBe(
      'The room’s count is lower than what was taken. Count the item now, then choose Nothing changed.',
    );
  });

  it('never tells anyone to retry a confirm the database will refuse again', () => {
    for (const sentence of [REMOVAL_EXCEEDS_STOCK, SUPERSEDED_BY_COUNT, PREDATES_STARTING_STOCK]) {
      expect(sentence).not.toMatch(/try again|then confirm|resolve it first/i);
    }
  });
});

describe('the fact and the step', () => {
  const REASONS = [
    'stock_count_unobserved',
    'earlier_movement_unresolved',
    'stock_changed_after_observation',
    'quantity_state_conflict',
    'possible_recorded_duplicate',
    'semantic_policy_not_accepted',
    'starting_stock_unknown',
    'multiple_camera_coverage',
    'camera_attribution_disabled',
    'camera_observer_only',
    'semantic_evidence_invalid',
    'product_identity_ambiguous',
    'product_identity_unreviewed',
    'product_size_unreadable',
    'package_unit_incompatible',
    'quantity_out_of_range',
  ];

  it.each(REASONS)('says the step for %s once, in the action', (reason) => {
    const guidance = inferenceReviewGuidance({ review_reason: reason })!;
    // The phone and the issue builder append the action to the message.
    expect(guidance.message.toLowerCase()).not.toContain(guidance.action.toLowerCase());
  });

  it('says what was true when the reading arrived, and leaves whether it still holds to the hold', () => {
    expect(inferenceReviewGuidance({ review_reason: 'earlier_movement_unresolved' })).toEqual({
      message: 'When the camera saw this, an earlier reading of this item was still waiting.',
      action: CHECK_COUNT_BEFORE_CONFIRMING,
      href: '/inventory',
      blocksApproval: false,
    });
  });

  it('asks the phone one clear question while the earlier reading waits, and after', () => {
    const [card] = buildPendingInferenceReviews([
      {
        id: 'result',
        camera_id: 'camera',
        captured_at: '2026-01-01T00:00:00Z',
        room_id: 'room',
        room_name: 'Supply',
        camera_label: 'Supply',
        thumbnail_url: null,
        thumbnail_path: null,
        pending_deltas: [
          {
            source_index: 0,
            class_name: 'Soap',
            quantity: -1,
            suggested_inventory_item_id: 'item',
          },
        ],
        summary: { contract: 'semantic-v1', review_reason: 'earlier_movement_unresolved' },
      },
    ]);
    const fact = 'When the camera saw this, an earlier reading of this item was still waiting.';
    const held = inferenceReviewToMobile(
      {
        ...card!,
        holds: [{ inventoryItemId: 'item', kind: 'earlier_waiting', blockingResultId: 'r1' }],
      },
      new Map([['item', { name: 'Soap', roomId: 'room', quantityOnHand: 4 }]]),
    );
    expect(held.question).toBe(
      `${fact} ${CHECK_COUNT_BEFORE_CONFIRMING} An earlier reading of Soap is waiting. Answer that one first.`,
    );
    // Once the earlier reading is answered the stamp stays, and stays true.
    const released = inferenceReviewToMobile(card!);
    expect(released.question).toBe(`${fact} ${CHECK_COUNT_BEFORE_CONFIRMING}`);
    expect(released.changes[0]).toMatchObject({ willApply: true });
  });
});

describe('camera review hold guidance', () => {
  it('explains a later count or adjustment without claiming it includes the movement', () => {
    expect(holdSentence('superseded', 'Soap')).toBe(
      'Soap’s count was changed after the camera saw this, so this reading can’t be added. If the count is right, choose Nothing changed. If it isn’t, count Soap now.',
    );
    expect(SUPERSEDED_BY_COUNT).toBe(
      'This item’s count was changed after the camera saw this, so this reading can’t be added. If the count is right, choose Nothing changed. If it isn’t, count this item now.',
    );
    expect(SUPERSEDED_BY_COUNT).not.toContain('already includes this change');
  });

  it('directs the reviewer to answer the earlier reading first', () => {
    expect(holdSentence('earlier_waiting', 'Soap')).toBe(
      'An earlier reading of Soap is waiting. Answer that one first.',
    );
    expect(holdSentence('earlier_waiting', 'this item')).toBe(EARLIER_READING_FIRST);
  });

  it('cites the two hold kinds and refusal reasons in the database migration', () => {
    const sql = readFileSync(
      new URL(
        '../../../../../supabase/migrations/20261018190000_camera_review_dead_ends.sql',
        import.meta.url,
      ),
      'utf8',
    );
    for (const literal of [
      "'superseded'",
      "'earlier_waiting'",
      "'stock changed after camera observation'",
      "'earlier camera movement needs review'",
    ]) {
      expect(sql).toContain(literal);
    }
  });
});

describe('the check-the-count sentence (PM-601)', () => {
  it('asks for the shelf and the package count, and keeps the "only if you know" condition', () => {
    expect(CHECK_COUNT_BEFORE_CONFIRMING).toBe(
      'Check the shelf and how many packages moved. Confirm only if you know what happened.',
    );
  });
  it.each([
    'semantic_policy_not_accepted',
    'product_identity_ambiguous',
    'product_identity_unreviewed',
    'product_size_unreadable',
    // 20261018190000: a person may answer both; a reading still superseded by a
    // count carries a hold instead, and the database refuses it.
    'quantity_state_conflict',
    'stock_changed_after_observation',
    'earlier_movement_unresolved',
  ])('is the action for the confirmable reason %s', (reason) => {
    expect(inferenceReviewGuidance({ review_reason: reason })?.action).toBe(
      CHECK_COUNT_BEFORE_CONFIRMING,
    );
  });
  it.each([
    'starting_stock_unknown',
    'multiple_camera_coverage',
    'camera_attribution_disabled',
    'camera_observer_only',
    'semantic_evidence_invalid',
    'package_unit_incompatible',
    'quantity_out_of_range',
    'not_a_known_reason',
  ])('never invites a confirmation for the blocked reason %s', (reason) => {
    // A blocked row cannot be confirmed, so its action stays a link label.
    const guidance = inferenceReviewGuidance({ review_reason: reason });
    expect(guidance?.blocksApproval).toBe(true);
    expect(guidance?.action).not.toBe(CHECK_COUNT_BEFORE_CONFIRMING);
  });
  it('reaches the phone through the existing question field for a reading waiting for a person', () => {
    const [review] = buildPendingInferenceReviews([
      {
        id: 'result',
        camera_id: 'camera',
        captured_at: '2026-01-01T00:00:00Z',
        room_id: 'room',
        room_name: 'Supply',
        camera_label: 'Supply',
        thumbnail_url: null,
        thumbnail_path: null,
        pending_deltas: [
          {
            source_index: 0,
            class_name: 'Acme Rice Brown 1 kg',
            quantity: -2,
            quantity_basis: 'package_count',
            unit_name: 'bag',
            suggested_inventory_item_id: 'item',
          },
        ],
        summary: {
          contract: 'semantic-v1',
          review_reason: 'semantic_policy_not_accepted',
          review: { item_name: 'Acme Rice Brown 1 kg', quantity: 2, direction: 'taken' },
        },
      },
    ]);
    expect(inferenceReviewToMobile(review!).question).toBe(
      `This camera reading is waiting for a person to confirm what was taken or added. ${CHECK_COUNT_BEFORE_CONFIRMING}`,
    );
  });
  it('keeps the no-picture sentence word for word', () => {
    expect(NO_REVIEW_PICTURES).toBe(
      'No review pictures are available. Check the shelf before confirming an inventory change.',
    );
  });
});

describe('the starting-count refusal', () => {
  it('says the count already includes the reading, and how to close it', () => {
    expect(PREDATES_STARTING_STOCK).toBe(
      'This happened before the shelf was last counted, so that count already includes it. Say nothing changed to close it.',
    );
  });

  it('sends an unknown starting count to the camera page, where the shelf is counted', () => {
    expect(inferenceReviewGuidance({ review_reason: 'starting_stock_unknown' })).toEqual({
      message:
        'The starting count is unknown. Count what is on the shelf now before resuming automatic tracking.',
      action: 'Count the shelf',
      href: '/camera',
      blocksApproval: true,
    });
  });

  it('cites the trigger refusal it rewords in the database migration', () => {
    const sql = readFileSync(
      new URL(
        '../../../../../supabase/migrations/20261018190000_camera_review_dead_ends.sql',
        import.meta.url,
      ),
      'utf8',
    );
    expect(sql).toContain("'conflict: movement predates starting stock'");
    expect(sql).toContain(
      "right(coalesce(new.monitoring_config_revision,''),43) is distinct from ':stock:'||v_epoch::text",
    );
  });
});

describe('camera review guidance', () => {
  it.each([
    'starting_stock_unknown',
    'multiple_camera_coverage',
    'camera_attribution_disabled',
    'camera_observer_only',
    'semantic_evidence_invalid',
    'package_unit_incompatible',
    'quantity_out_of_range',
  ])('keeps %s blocked on both web and existing mobile contracts', (reason) => {
    const [review] = buildPendingInferenceReviews([
      {
        id: 'result',
        camera_id: 'camera',
        captured_at: '2026-01-01T00:00:00Z',
        room_id: 'room',
        room_name: 'Supply',
        camera_label: 'Supply',
        thumbnail_url: null,
        thumbnail_path: null,
        pending_deltas: [{ inventory_item_id: 'item', quantity: -1, confidence: 0.99 }],
        summary: { contract: 'semantic-v1', review_reason: reason },
      },
    ]);
    expect(review?.guidance?.blocksApproval).toBe(true);
    expect(review?.issues.length).toBeGreaterThan(0);
    const mobile = inferenceReviewToMobile(review!);
    expect(mobile.question).toContain(review!.guidance!.message);
    expect(mobile.changes.every((change) => !change.willApply)).toBe(true);
    expect(mobile.issues.length).toBeGreaterThan(0);
  });
  it.each([
    'product_identity_ambiguous',
    'product_identity_unreviewed',
    'product_size_unreadable',
    'semantic_policy_not_accepted',
  ])('explains %s without inventing an automatic match', (reason) => {
    expect(inferenceReviewGuidance({ review_reason: reason })).toMatchObject({
      blocksApproval: false,
      href: '/inventory',
    });
  });
  it('lets a person confirm a reading held back only for want of an accepted policy', () => {
    // The row exactly as apply_semantic_camera_result parks it: one proposal at
    // source index 0, signed, with the room's matched item as a suggestion.
    const [review] = buildPendingInferenceReviews([
      {
        id: 'result',
        camera_id: 'camera',
        captured_at: '2026-01-01T00:00:00Z',
        room_id: 'room',
        room_name: 'Supply',
        camera_label: 'Supply',
        thumbnail_url: null,
        thumbnail_path: null,
        pending_deltas: [
          {
            source_index: 0,
            class_name: 'Acme Rice Brown 1 kg',
            quantity: -2,
            quantity_basis: 'package_count',
            unit_name: 'bag',
            suggested_inventory_item_id: 'item',
          },
        ],
        summary: {
          contract: 'semantic-v1',
          review_reason: 'semantic_policy_not_accepted',
          review: { item_name: 'Acme Rice Brown 1 kg', quantity: 2, direction: 'taken' },
        },
      },
    ]);
    expect(review?.issues).toEqual([]);
    expect(review?.guidance?.blocksApproval).toBe(false);
    expect(review?.deltas).toHaveLength(1);
    expect(review?.deltas[0]).toMatchObject({
      sourceIndex: 0,
      inventoryItemId: null,
      suggestedInventoryItemId: 'item',
      signedQuantity: -2,
    });
    const mobile = inferenceReviewToMobile(review!);
    expect(mobile.issues).toEqual([]);
    expect(mobile.question).toContain('waiting for a person to confirm');
    expect(mobile.changes).toEqual([
      expect.objectContaining({
        changeIndex: 0,
        inventoryItemId: null,
        suggestedItemId: 'item',
        quantity: -2,
        direction: 'remove',
        willApply: true,
        needsItemChoice: false,
      }),
    ]);
  });
  it.each([
    // What the gate parks when it can offer no item: an unmatched label, another
    // counting unit, or a take beyond the count.
    [
      'a proposal with no suggested item',
      { source_index: 0, class_name: 'Acme Rice Brown 1 kg', quantity: -2, unit_name: 'bag' },
      'semantic_policy_not_accepted',
    ],
    // A row parked under the old gate kept the helper's own delta.
    [
      'an older parked reading',
      { class_name: 'Acme Rice Brown 1 kg', quantity: -2 },
      'semantic_policy_not_accepted',
    ],
    [
      'a new product under an accepted policy',
      { source_index: 0, class_name: 'Acme Rice Brown 1 kg', quantity: 2, unit_name: 'bag' },
      'product_identity_unreviewed',
    ],
  ] as const)('asks a person to name the item for %s', (_label, pending, reason) => {
    const [review] = buildPendingInferenceReviews([
      {
        id: 'result',
        camera_id: 'camera',
        captured_at: '2026-01-01T00:00:00Z',
        room_id: 'room',
        room_name: 'Supply',
        camera_label: 'Supply',
        thumbnail_url: null,
        thumbnail_path: null,
        pending_deltas: [pending],
        summary: {
          contract: 'semantic-v1',
          review_reason: reason,
          review: {
            item_name: 'Acme Rice Brown 1 kg',
            quantity: 2,
            direction: pending.quantity > 0 ? 'added' : 'taken',
          },
        },
      },
    ]);
    expect(review?.issues).toEqual([]);
    expect(review?.guidance?.blocksApproval).toBe(false);
    const mobile = inferenceReviewToMobile(review!);
    expect(mobile.issues).toEqual([]);
    expect(mobile.changes).toEqual([
      expect.objectContaining({
        inventoryItemId: null,
        suggestedItemId: null,
        quantity: pending.quantity,
        willApply: false,
        needsItemChoice: true,
      }),
    ]);
  });
  it('preserves ordinary explicit human review', () => {
    expect(inferenceReviewGuidance({})).toBeNull();
    expect(inferenceReviewGuidance({ review_reason: 'action_unknown' })).toBeNull();
  });
  it('leaves a question card asking its own note, without the count sentence', () => {
    const [review] = buildPendingInferenceReviews([
      {
        id: 'result',
        camera_id: 'camera',
        captured_at: '2026-01-01T00:00:00Z',
        room_id: 'room',
        room_name: 'Supply',
        camera_label: 'Supply',
        thumbnail_url: null,
        thumbnail_path: null,
        pending_deltas: [],
        summary: {
          contract: 'semantic-v1',
          review_reason: 'action_unknown',
          event_type: 'unresolved_activity',
          display_text: 'Someone reached into the shelf.',
        },
      },
    ]);
    expect(review?.guidance).toBeNull();
    const question = inferenceReviewToMobile(review!).question;
    expect(question).toContain('Someone reached into the shelf.');
    expect(question).not.toContain(CHECK_COUNT_BEFORE_CONFIRMING);
  });
  it('fails closed for unknown reasons without displaying the raw value', () => {
    const guidance = inferenceReviewGuidance({ review_reason: 'rtsp://private:password@camera' });
    expect(guidance?.blocksApproval).toBe(true);
    expect(JSON.stringify(guidance)).not.toContain('private');
    expect(inferenceReviewGuidance({ review_reason: { unexpected: true } })?.blocksApproval).toBe(
      true,
    );
  });
  it('keeps an old text question without claiming expired local images exist', () => {
    const [review] = buildPendingInferenceReviews(
      [
        {
          id: 'result',
          camera_id: 'camera',
          captured_at: '2026-01-01T00:00:00Z',
          room_id: 'room',
          room_name: 'Supply',
          camera_label: 'Supply',
          thumbnail_url: null,
          thumbnail_path: null,
          pending_deltas: [],
          summary: {
            contract: 'text-v1',
            event_type: 'unresolved_activity',
            display_text: 'An item moved.',
          },
          local_evidence_pairs: 2,
          agent_ref: 'helper',
          agent_request_id: 'request',
        },
      ],
      Date.parse('2026-09-23T00:00:00Z'),
    );
    expect(review).toBeDefined();
    expect(review?.localEvidence).toBeNull();
  });
});

describe('the room-list reason a waiting reading names (PM-497 A2)', () => {
  const waiting = (reason: string, status = 'matched') => ({
    review_reason: 'semantic_policy_not_accepted',
    catalog_selection: { status },
    catalog_suggestion: { suggested_inventory_item_id: null, reason },
  });

  it('says why the camera could not write it, instead of only "waiting for a person"', () => {
    expect(inferenceReviewGuidance(waiting('not_matched', 'not_on_list'))?.message).toBe(
      'This product isn’t on the room’s list. Add it, or choose the item it is.',
    );
    expect(inferenceReviewGuidance(waiting('not_matched', 'uncertain'))?.message).toBe(
      'The camera wasn’t sure which product this was.',
    );
    expect(inferenceReviewGuidance(waiting('unit_mismatch'))?.message).toBe(
      'The camera saw a package that doesn’t match the unit this item is counted in.',
    );
    expect(inferenceReviewGuidance(waiting('out_of_range'))?.message).toBe(
      'The camera saw more taken than the room’s count holds.',
    );
    expect(inferenceReviewGuidance(waiting('snapshot_changed_or_truncated'))?.message).toBe(
      'The room’s list changed after the camera saw this.',
    );
  });

  it('keeps every such reading confirmable', () => {
    for (const reason of ['not_matched', 'unit_mismatch', 'duplicate_active_row', 'no_canonical']) {
      const guidance = inferenceReviewGuidance(waiting(reason, 'not_on_list'));
      expect(guidance?.blocksApproval).toBe(false);
      expect(guidance?.action).toBe(CHECK_COUNT_BEFORE_CONFIRMING);
    }
  });

  it('keeps the usual sentence when the choice survived or no reason was stamped', () => {
    const usual = 'This camera reading is waiting for a person to confirm what was taken or added.';
    expect(inferenceReviewGuidance(waiting('survived'))?.message).toBe(usual);
    expect(
      inferenceReviewGuidance({ review_reason: 'semantic_policy_not_accepted' })?.message,
    ).toBe(usual);
    expect(inferenceReviewGuidance(waiting('a reason nobody wrote'))?.message).toBe(usual);
  });
});
