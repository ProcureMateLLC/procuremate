import { describe, expect, it } from 'vitest';
import {
  buildLiveActivityEvents,
  type LiveActivityResult,
  type LiveActivityChange,
} from '../live-activity';

const now = Date.parse('2026-10-11T04:00:00Z');
const at = new Date(now - 5_000).toISOString();
const result = (overrides: Partial<LiveActivityResult> = {}): LiveActivityResult => ({
  id: 'result-1',
  camera_id: 'camera-1',
  captured_at: at,
  created_at: at,
  status: 'needs_review',
  summary: { contract: 'semantic-v1', event_type: 'shelf_change' },
  pending_deltas: [
    {
      inventory_item_id: 'item-1',
      class_name: 'Listerine',
      quantity: -2,
      confidence: 0.7,
      matched: true,
      inventory_delta_direction: 'add',
    },
  ],
  thumbnail_url: null,
  thumbnail_path: null,
  camera_label: 'Pantry',
  room_id: 'room-1',
  room_name: 'Pantry',
  ...overrides,
});
const change = (overrides: Partial<LiveActivityChange> = {}): LiveActivityChange => ({
  id: 'change-1',
  inference_result_id: 'result-1',
  inventory_item_id: 'item-1',
  quantity_delta: 1,
  created_at: at,
  undo_of_change_id: null,
  ...overrides,
});
const names = new Map([['item-1', 'Listerine']]);

describe('live camera activity facts', () => {
  it('keeps a model suggestion pending and uses its stored sign, not contradictory direction metadata', () => {
    expect(buildLiveActivityEvents([result()], [], [], names, now)).toEqual([
      expect.objectContaining({ productName: 'Listerine', quantity: -2, state: 'pending' }),
    ]);
  });
  it.each([-17, 17])('keeps the named product without stating its unchecked count %s', (guess) => {
    const events = buildLiveActivityEvents(
      [
        result({
          summary: {
            contract: 'semantic-v1',
            event_type: 'shelf_change',
            semantic: { product: { name: 'Listerine' } },
          },
          pending_deltas: [
            {
              class_name: 'Listerine',
              suggested_inventory_item_id: 'item-1',
              quantity: guess,
              confidence: 0,
            },
          ],
        }),
      ],
      [change()],
      [],
      names,
      now,
    );
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ productName: 'Listerine', quantity: null, state: 'pending' }),
        expect.objectContaining({ productName: 'Listerine', quantity: 1, state: 'confirmed' }),
      ]),
    );
    expect(events).toHaveLength(2);
  });
  it('retains a checked semantic count in pending activity', () => {
    const events = buildLiveActivityEvents(
      [
        result({
          summary: {
            contract: 'semantic-v1',
            event_type: 'shelf_change',
            semantic: { product: { name: 'Listerine' } },
            quantity_evidence: {
              kind: 'individual',
              packages_moved: 2,
              units_per_package: 1,
              label_text: '',
              before: 5,
              after: 3,
            },
          },
        }),
      ],
      [],
      [],
      names,
      now,
    );
    expect(events).toEqual([
      expect.objectContaining({ productName: 'Listerine', quantity: -2, state: 'pending' }),
    ]);
  });
  it('uses only actual ledger quantities for confirmation, including partially reviewed results', () => {
    const events = buildLiveActivityEvents([result()], [change()], [], names, now);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ quantity: -2, state: 'pending' }),
        expect.objectContaining({ quantity: 1, state: 'confirmed' }),
      ]),
    );
    expect(events).toHaveLength(2);
  });
  it('does not mistake approved empty or no-change observations for a confirmed movement', () => {
    expect(
      buildLiveActivityEvents(
        [result({ status: 'approved', pending_deltas: null })],
        [],
        [],
        names,
        now,
      ),
    ).toEqual([]);
    expect(
      buildLiveActivityEvents(
        [result({ summary: { contract: 'semantic-v1', event_type: 'no_change' } })],
        [],
        [],
        names,
        now,
      ),
    ).toEqual([]);
  });
  it('never invents a product, direction or quantity for an unresolved zero-delta action', () => {
    const events = buildLiveActivityEvents(
      [
        result({
          summary: {
            contract: 'semantic-v1',
            event_type: 'unresolved_activity',
            display_text: 'Something moved',
          },
          pending_deltas: [{ quantity: 0, confidence: 0 }],
        }),
      ],
      [],
      [],
      names,
      now,
    );
    expect(events).toEqual([
      expect.objectContaining({ productName: null, quantity: null, state: 'pending' }),
    ]);
  });
  it('replaces confirmation with an explicit undone state and does not turn undo into a camera return', () => {
    const events = buildLiveActivityEvents(
      [result({ status: 'approved' })],
      [change()],
      [{ undo_of_change_id: 'change-1', created_at: new Date(now).toISOString() }],
      names,
      now,
    );
    expect(events).toEqual([expect.objectContaining({ state: 'undone', quantity: null })]);
  });
  it('suppresses rejected suggestions, malformed quantities, stale captures and unrelated ledger rows', () => {
    expect(
      buildLiveActivityEvents(
        [
          result({ status: 'rejected' }),
          result({ id: 'bad', pending_deltas: [{ quantity: Number.NaN, class_name: 'Guess' }] }),
          result({ id: 'old', captured_at: new Date(now - 180_000).toISOString() }),
        ],
        [change({ inference_result_id: 'another-result' })],
        [],
        names,
        now,
      ),
    ).toEqual([]);
  });
  it('does not substitute another catalog item when a confirmed target no longer resolves', () => {
    expect(
      buildLiveActivityEvents([result({ status: 'approved' })], [change()], [], new Map(), now),
    ).toEqual([expect.objectContaining({ productName: null, quantity: 1, state: 'confirmed' })]);
  });
});
