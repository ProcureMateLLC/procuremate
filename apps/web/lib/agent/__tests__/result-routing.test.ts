import { describe, expect, it } from 'vitest';
import {
  isTextContractResult,
  isUnidentifiedObservation,
  isUnrecognizedChange,
  isRoutineNoChange,
  routeAgentResult,
  shouldSurfaceInferenceReview,
} from '../result-routing';

describe('routeAgentResult', () => {
  it('turns the legacy count-unchanged zero delta into quiet telemetry', () => {
    const routed = routeAgentResult(
      {
        event_type: 'ambiguous_activity',
        direction: 'none',
        display_text: 'shelf touched, Gloves count unchanged — possible pick from a stacked row',
      },
      [{ quantity: 0, confidence: 0, inventory_delta_direction: 'none' }],
    );

    expect(routed).toMatchObject({ kind: 'no_change', decisionRequired: false, deltas: [] });
    expect(routed.summary.event_type).toBe('no_change');
  });

  it('keeps a truly unresolved event as one human decision', () => {
    const routed = routeAgentResult(
      {
        event_type: 'ambiguous_activity',
        display_text: 'activity detected, no shelf change identified',
      },
      [],
    );

    expect(routed.kind).toBe('unresolved_activity');
    expect(routed.decisionRequired).toBe(true);
    expect(routed.deltas).toEqual([
      expect.objectContaining({ quantity: 0, inventory_delta_direction: 'none' }),
    ]);
  });

  it('normalizes rearrangement to an informational event with no delta', () => {
    const routed = routeAgentResult(
      {
        event_type: 'shelf_change',
        direction: 'none',
        display_text: 'items rearranged, no net change (Gloves)',
      },
      [],
    );

    expect(routed).toMatchObject({ kind: 'rearranged', decisionRequired: false, deltas: [] });
    expect(routed.summary.event_type).toBe('rearranged');
  });

  it('leaves identified signed deltas for the existing confidence gate', () => {
    const delta = {
      class_name: 'Gloves',
      quantity: -2,
      confidence: 0.96,
      machine_corroborated: true,
      event_evidence_verified: true,
      quantity_basis: 'base_units' as const,
    };
    expect(routeAgentResult({ event_type: 'shelf_change' }, [delta])).toMatchObject({
      kind: 'inventory_change',
      deltas: [delta],
    });
  });
});

describe('decision-only queue predicate', () => {
  it('hides legacy routine checks but keeps item and action ambiguity', () => {
    const routine = {
      summary: {
        event_type: 'ambiguous_activity',
        display_text: 'Gloves count unchanged',
      },
      pendingDeltas: [{ quantity: 0 }],
      thumbnailPath: 'org/o1/cam-1/1.jpg',
    };
    expect(isRoutineNoChange(routine.summary, routine.pendingDeltas)).toBe(true);
    expect(shouldSurfaceInferenceReview(routine)).toBe(false);
    expect(
      shouldSurfaceInferenceReview({
        summary: { event_type: 'unresolved_activity' },
        pendingDeltas: [{ quantity: 0 }],
        thumbnailPath: 'org/o1/cam-1/1.jpg',
      }),
    ).toBe(true);
    // A weak catalog candidate is still a decision: the reviewer picks the item.
    expect(
      shouldSurfaceInferenceReview({
        summary: { event_type: 'shelf_change' },
        pendingDeltas: [
          { quantity: -1, inventory_item_id: null, suggested_inventory_item_id: 'item-2' },
        ],
        thumbnailPath: 'org/o1/cam-1/1.jpg',
      }),
    ).toBe(true);
  });

  it('never surfaces a result stored without its evidence image', () => {
    // No photo, no review item (PM-457): even a genuine decision is refused
    // when there is nothing for the reviewer to look at.
    expect(
      shouldSurfaceInferenceReview({
        summary: { event_type: 'unresolved_activity' },
        pendingDeltas: [{ quantity: 0 }],
        thumbnailPath: null,
      }),
    ).toBe(false);
    expect(
      shouldSurfaceInferenceReview({
        summary: { event_type: 'shelf_change' },
        pendingDeltas: [{ quantity: 3, class_name: 'Water', inventory_item_id: 'item-1' }],
        thumbnailPath: null,
      }),
    ).toBe(false);
  });

  it('hides a shelf change that matched nothing in the room catalog', () => {
    // The gate stamps `matched` / `suggested_inventory_item_id` on every delta
    // with even a similarity candidate. Nothing stamped = the camera described
    // something that is not tracked stock (a bed, a phone) — no decision to make.
    const unrecognized = {
      summary: { event_type: 'shelf_change', display_text: '1 bed added; 1 pillow removed' },
      pendingDeltas: [
        { quantity: 1, class_name: 'bed', confidence: 0.49 },
        { quantity: -1, class_name: 'pillow', confidence: 0.49 },
      ],
      thumbnailPath: 'org/o1/cam-1/1.jpg',
    };
    expect(isUnrecognizedChange(unrecognized.summary, unrecognized.pendingDeltas)).toBe(true);
    expect(shouldSurfaceInferenceReview(unrecognized)).toBe(false);

    // One matched sibling makes the whole result a decision again.
    expect(
      shouldSurfaceInferenceReview({
        summary: { event_type: 'shelf_change' },
        pendingDeltas: [
          { quantity: 1, class_name: 'bed' },
          { quantity: -2, class_name: 'Gloves', matched: true, match_ambiguous: true },
        ],
        thumbnailPath: 'org/o1/cam-1/1.jpg',
      }),
    ).toBe(true);
    // A resolved item id counts as a candidate too.
    expect(
      shouldSurfaceInferenceReview({
        summary: { event_type: 'shelf_change' },
        pendingDeltas: [{ quantity: 3, class_name: 'Water', inventory_item_id: 'item-1' }],
        thumbnailPath: 'org/o1/cam-1/1.jpg',
      }),
    ).toBe(true);
    // The unresolved sentinel is unmatched by design and stays a decision.
    expect(isUnrecognizedChange({ event_type: 'unresolved_activity' }, [{ quantity: 0 }])).toBe(
      false,
    );
    // Unknown or missing event types fail open into the queue.
    expect(isUnrecognizedChange({}, [{ quantity: 1, class_name: 'bed' }])).toBe(false);
  });
});

describe('text-contract surfacing (PM-449/PM-452)', () => {
  const textQuestion = {
    summary: {
      event_type: 'unresolved_activity',
      contract: 'text-v1',
      display_text: 'Someone took something from this shelf.',
    },
    pendingDeltas: [{ quantity: 0 }],
    thumbnailPath: null,
  };

  it('surfaces a text-contract question without a photo — the question stands alone', () => {
    expect(isTextContractResult(textQuestion.summary)).toBe(true);
    expect(shouldSurfaceInferenceReview(textQuestion)).toBe(true);
  });

  it('surfaces an unresolved semantic product event without requiring an uploaded photo', () => {
    expect(
      shouldSurfaceInferenceReview({
        summary: { contract: 'semantic-v1', event_type: 'product_change' },
        pendingDeltas: [{ quantity: 3, quantity_basis: 'package_count' }],
        thumbnailPath: null,
      }),
    ).toBe(true);
  });

  it('still hides a photo-less imagery-era row (PM-457 unchanged for old rows)', () => {
    expect(
      shouldSurfaceInferenceReview({
        summary: { event_type: 'unresolved_activity', display_text: 'Something happened.' },
        pendingDeltas: [{ quantity: 0 }],
        thumbnailPath: null,
      }),
    ).toBe(false);
  });

  it('a text-contract marker is a real value, not any truthy summary', () => {
    expect(isTextContractResult({ contract: 'text-v2-imaginary' })).toBe(false);
    expect(isTextContractResult({})).toBe(false);
    expect(isTextContractResult(null)).toBe(false);
    expect(isTextContractResult('text-v1')).toBe(false);
  });
});

describe('isUnidentifiedObservation — what the repeat-problem banner counts', () => {
  const reading = {
    summary: {
      contract: 'semantic-v1',
      event_type: 'product_change',
      review_reason: 'semantic_policy_not_accepted',
      review: { item_name: 'Acme Rice Brown 1 kg', quantity: 2, direction: 'taken' },
    },
    pendingDeltas: [{ source_index: 0, class_name: 'Acme Rice Brown 1 kg', quantity: -2 }],
  };

  it('never counts a named reading that is only waiting for a person', () => {
    expect(isUnidentifiedObservation(reading)).toBe(false);
    expect(
      isUnidentifiedObservation({
        ...reading,
        pendingDeltas: [{ source_index: 0, quantity: -2, suggested_inventory_item_id: 'item-1' }],
      }),
    ).toBe(false);
  });

  it('counts an observation the helper could not resolve', () => {
    expect(
      isUnidentifiedObservation({
        summary: {
          contract: 'text-v1',
          event_type: 'unresolved_activity',
          review_reason: 'action_unknown',
          display_text: 'Someone took something from this shelf.',
          review: { item_name: 'Gauze', quantity: 1, direction: null },
        },
        pendingDeltas: [{ quantity: 0 }],
      }),
    ).toBe(true);
    expect(
      isUnidentifiedObservation({
        summary: { contract: 'text-v1', review_reason: 'action_unknown' },
        pendingDeltas: [{ quantity: -1, inventory_item_id: 'item-1' }],
      }),
    ).toBe(true);
  });

  it('counts a change that names no product and suggests no item', () => {
    expect(
      isUnidentifiedObservation({
        summary: { contract: 'text-v1', event_type: 'product_change' },
        pendingDeltas: [{ quantity: -1, class_name: 'Unidentified shelf activity' }],
      }),
    ).toBe(true);
    expect(
      isUnidentifiedObservation({
        summary: { event_type: 'shelf_change' },
        pendingDeltas: [{ quantity: -1, class_name: 'Gloves', inventory_item_id: 'item-1' }],
      }),
    ).toBe(false);
  });
});
