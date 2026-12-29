import type { MobileLocationsResponse, MobileScanAnalysis } from '@procuremate/shared-types';

import type { CaptureQueueRecord } from '../../../lib/offline/capture-queue';
import {
  addableLines,
  capturableRooms,
  captureStatusLabel,
  isRetryableCapture,
  commitLines,
  isAddable,
  isCommittable,
  toReviewItems,
  unmatchedCount,
  unresolvedCount,
} from '../presentation';
import { parseQuantityInput } from '../../../lib/forms/quantity';

function room(overrides: Partial<MobileLocationsResponse['buildings'][number]['rooms'][number]>) {
  return {
    id: 'room-1',
    name: 'Main stockroom',
    buildingId: 'building-1',
    reservedKind: null,
    canCapture: true,
    cameraLive: false,
    inventoryCount: 0,
    criticalCount: 0,
    moveCount: 0,
    lowCount: 0,
    attentionCount: 0,
    ...overrides,
  };
}

describe('capturableRooms', () => {
  it('flattens rooms that accept a capture and names their building', () => {
    const locations: MobileLocationsResponse = {
      buildings: [
        {
          id: 'building-1',
          name: 'North shelter',
          address: null,
          inventoryCount: 0,
          criticalCount: 0,
          moveCount: 0,
          lowCount: 0,
          attentionCount: 0,
          rooms: [room({}), room({ id: 'room-2', name: 'Closet' })],
        },
      ],
    };

    expect(capturableRooms(locations)).toEqual([
      { id: 'room-1', name: 'Main stockroom', buildingName: 'North shelter' },
      { id: 'room-2', name: 'Closet', buildingName: 'North shelter' },
    ]);
  });

  it('omits rooms the server refuses captures for, such as Unassigned', () => {
    const locations: MobileLocationsResponse = {
      buildings: [
        {
          id: 'building-1',
          name: 'North shelter',
          address: null,
          inventoryCount: 0,
          criticalCount: 0,
          moveCount: 0,
          lowCount: 0,
          attentionCount: 0,
          rooms: [
            room({ id: 'unassigned', reservedKind: 'unassigned', canCapture: false }),
            room({ id: 'room-2' }),
          ],
        },
      ],
    };

    expect(capturableRooms(locations).map((option) => option.id)).toEqual(['room-2']);
  });
});

describe('toReviewItems', () => {
  it('carries an unknown count through as null instead of a number', () => {
    const analysis: MobileScanAnalysis = {
      engine: 'claude',
      items: [
        {
          name: 'Bandages',
          quantity: null,
          unit: 'each',
          brand: null,
          codes: [],
          countConfidence: 'low',
          suggestion: null,
        },
      ],
    };

    expect(toReviewItems(analysis)[0]).toMatchObject({ name: 'Bandages', quantity: null });
  });

  it('keeps duplicate product names addressable with distinct keys', () => {
    const analysis: MobileScanAnalysis = {
      engine: 'claude',
      items: [
        {
          name: 'Gloves',
          quantity: 1,
          unit: 'each',
          brand: null,
          codes: [],
          countConfidence: 'high',
          suggestion: null,
        },
        {
          name: 'Gloves',
          quantity: 2,
          unit: 'each',
          brand: null,
          codes: [],
          countConfidence: 'high',
          suggestion: null,
        },
      ],
    };

    const [first, second] = toReviewItems(analysis);
    expect(first?.key).not.toBe(second?.key);
  });
});

describe('parseQuantityInput', () => {
  it.each([
    ['0', 0],
    ['7', 7],
    ['  12  ', 12],
  ])('accepts the whole number %s', (raw, value) => {
    expect(parseQuantityInput(raw)).toEqual({ ok: true, value });
  });

  it('refuses a blank box rather than defaulting it to zero', () => {
    expect(parseQuantityInput('   ')).toEqual({ ok: false, reason: 'Enter a count' });
  });

  it.each(['1.5', '-2', 'twelve', '1e3', '٣'])('refuses %s', (raw) => {
    expect(parseQuantityInput(raw)).toMatchObject({ ok: false });
  });

  it('refuses a count past safe integer range', () => {
    expect(parseQuantityInput('9'.repeat(20))).toEqual({
      ok: false,
      reason: 'That count is too large',
    });
  });
});

describe('unresolvedCount', () => {
  it('counts only the lines still missing a human-supplied number', () => {
    expect(
      unresolvedCount([
        {
          key: 'a',
          name: 'A',
          quantity: null,
          unit: 'each',
          countConfidence: 'low',
          suggestion: null,
          codes: [],
        },
        {
          key: 'b',
          name: 'B',
          quantity: 0,
          unit: 'each',
          countConfidence: 'high',
          suggestion: null,
          codes: [],
        },
        {
          key: 'c',
          name: 'C',
          quantity: 3,
          unit: 'each',
          countConfidence: 'high',
          suggestion: null,
          codes: [],
        },
      ]),
    ).toBe(1);
  });
});

describe('capture queue presentation', () => {
  function record(status: CaptureQueueRecord['status']): CaptureQueueRecord {
    return {
      attempts: 0,
      byteSize: 10,
      cleanupAttempts: 0,
      context: { kind: 'capture_analysis', roomId: 'room-1', source: 'camera' },
      createdAt: 0,
      fileName: 'capture.jpg',
      id: 'capture-1',
      idempotencyKey: 'pm-shelf-upload-v1.abc.10.jpeg',
      mime: 'image/jpeg',
      nextRetryAt: null,
      organizationId: 'org-1',
      privateFilePath: '/captures/capture-1.jpg',
      remoteBucket: null,
      remoteKey: null,
      status,
      userId: 'user-1',
    };
  }

  it('labels every queue status in plain language', () => {
    const statuses: CaptureQueueRecord['status'][] = [
      'pending',
      'uploading',
      'retry_wait',
      'failed',
      'uploaded_cleanup_pending',
      'uploaded_pending_analysis',
      'cleanup_pending',
    ];
    for (const status of statuses) {
      expect(captureStatusLabel(status)).toMatch(/\S/);
    }
  });

  it('offers a retry only for captures the person can actually act on', () => {
    expect(isRetryableCapture(record('failed'))).toBe(true);
    expect(isRetryableCapture(record('retry_wait'))).toBe(true);
    expect(isRetryableCapture(record('uploading'))).toBe(false);
    expect(isRetryableCapture(record('uploaded_cleanup_pending'))).toBe(false);
  });
});

/**
 * What may be written. A count needs a number the person supplied AND a row in
 * the room being counted — the match is narrowed to the room server-side, so a
 * null suggestion means "not tracked on this shelf", not "unknown product".
 */
describe('committable lines', () => {
  const line = (
    overrides: Partial<Parameters<typeof isCommittable>[0]>,
  ): Parameters<typeof isCommittable>[0] => ({
    key: 'k',
    name: 'Gloves',
    quantity: 3,
    unit: 'each',
    countConfidence: 'high',
    suggestion: { id: 'item-1', name: 'Gloves', score: 1, via: 'code' },
    codes: [],
    ...overrides,
  });

  it('accepts a counted line matched to stock in this room', () => {
    expect(isCommittable(line({}))).toBe(true);
  });

  it('refuses a line the person has not counted', () => {
    expect(isCommittable(line({ quantity: null }))).toBe(false);
  });

  it('refuses a line with no row in this room', () => {
    expect(isCommittable(line({ suggestion: null }))).toBe(false);
  });

  // Zero is a real count: the shelf is empty and someone confirmed it.
  it('accepts a confirmed count of zero', () => {
    expect(isCommittable(line({ quantity: 0 }))).toBe(true);
  });

  it('maps only the committable lines into the commit payload', () => {
    expect(
      commitLines([
        line({}),
        line({ key: 'b', quantity: null }),
        line({ key: 'c', suggestion: null }),
        line({
          key: 'd',
          quantity: 0,
          suggestion: { id: 'item-2', name: 'Soap', score: 0.8, via: 'name' },
        }),
      ]),
    ).toEqual([
      { inventory_item_id: 'item-1', counted_quantity: 3 },
      { inventory_item_id: 'item-2', counted_quantity: 0 },
    ]);
  });

  it('counts the lines that matched nothing in this room', () => {
    expect(unmatchedCount([line({}), line({ key: 'b', suggestion: null })])).toBe(1);
  });

  // An unmatched line becomes addable once the person supplies a real count —
  // the human, not the model, asserts the number the create writes. Zero is
  // NOT addable: an item that is not tracked here and not on the shelf is
  // nothing to record (unlike a count, where zero is a real answer).
  it('adds only unmatched lines the person gave a positive count to', () => {
    expect(isAddable(line({ suggestion: null }))).toBe(true);
    expect(isAddable(line({}))).toBe(false);
    expect(isAddable(line({ suggestion: null, quantity: null }))).toBe(false);
    expect(isAddable(line({ suggestion: null, quantity: 0 }))).toBe(false);
  });

  it('maps only the addable lines into the create payload', () => {
    expect(
      addableLines([
        line({ suggestion: null }),
        line({ key: 'b', suggestion: null, quantity: null }),
        line({ key: 'c' }),
        line({ key: 'd', name: 'Soap', suggestion: null, quantity: 7 }),
      ]),
    ).toEqual([
      { display_name: 'Gloves', quantity: 3 },
      { display_name: 'Soap', quantity: 7 },
    ]);
  });

  // PM-418: codes read off the label ride along on the commit so the server can
  // silently attach them to the confirmed product; a code-less line omits the
  // field entirely rather than sending an empty array.
  it('sends the label codes with their line, and only when there are some', () => {
    expect(
      commitLines([
        // The oversized "code" is read noise; it stays client-side so the
        // ride-along can never trip the server's per-code bound.
        line({ codes: ['012345678905', 'HX-750-B2', 'x'.repeat(100)] }),
        line({
          key: 'b',
          quantity: 2,
          suggestion: { id: 'item-2', name: 'Soap', score: 0.8, via: 'name' },
        }),
      ]),
    ).toEqual([
      {
        inventory_item_id: 'item-1',
        counted_quantity: 3,
        codes: ['012345678905', 'HX-750-B2'],
      },
      { inventory_item_id: 'item-2', counted_quantity: 2 },
    ]);
  });
});
