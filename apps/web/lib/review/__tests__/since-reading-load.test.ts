import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PendingInferenceReview, ReviewDelta } from '@/lib/inventory/pending-inference';

vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
const { logger } = await import('@/lib/logger');

import { COMMUTING_SOURCES, SINCE_READING_MAX_LINES } from '../since-reading';
import { loadSinceReading, sinceReadingItemIds, withSinceReading } from '../since-reading-load';

const SOAP = '33333333-3333-4333-8333-333333333333';
const RICE = '44444444-4444-4444-8444-444444444444';
const ANA = '55555555-5555-4555-8555-555555555555';

function delta(overrides: Partial<ReviewDelta> = {}): ReviewDelta {
  return {
    sourceIndex: 0,
    inventoryItemId: null,
    suggestedInventoryItemId: SOAP,
    label: 'Soap',
    signedQuantity: 24,
    confidence: 0.9,
    unitName: null,
    packaging: null,
    matchScore: null,
    ambiguous: false,
    needsItemChoice: false,
    directionConflict: false,
    ...overrides,
  };
}

function review(overrides: Partial<PendingInferenceReview> = {}): PendingInferenceReview {
  return {
    resultId: 'reading-1',
    cameraId: 'camera-1',
    cameraLabel: 'Supply',
    roomId: 'room-1',
    roomName: 'Supply',
    capturedAt: '2026-10-21T10:00:00.000Z',
    thumbnailUrl: null,
    thumbnailPath: null,
    deltas: [delta()],
    issues: [],
    activityNote: null,
    localEvidence: null,
    reviewContext: null,
    countUnchecked: false,
    unidentified: false,
    catalogStatus: null,
    cameraProduct: null,
    catalogChoiceId: null,
    catalogStampReason: null,
    receivedAt: '2026-10-21T10:00:04.000Z',
    sameProductPending: false,
    oneTapSettlesAt: null,
    ...overrides,
  };
}

interface ChangeRow {
  organization_id: string;
  inventory_item_id: string;
  inference_result_id: string | null;
  created_at: string;
  created_by: string | null;
  source: string;
  quantity_delta: number;
  transfer_id: string | null;
  undo_of_change_id: string | null;
}

function change(overrides: Partial<ChangeRow> = {}): ChangeRow {
  return {
    organization_id: 'org-1',
    inventory_item_id: SOAP,
    inference_result_id: null,
    created_at: '2026-10-21T10:20:00.000Z',
    created_by: ANA,
    source: 'vendor_delivery',
    quantity_delta: 24,
    transfer_id: null,
    undo_of_change_id: null,
    ...overrides,
  };
}

/**
 * A PostgREST stand-in that applies what this loader asks for: eq, in, is,
 * the commuting `or`, neq, gt, ascending order, limit and an exact count. One
 * builder per query, every call recorded, so a test can read each query.
 */
function makeSb(
  changes: ChangeRow[],
  options: { failChanges?: boolean; users?: { data: unknown; error: unknown } } = {},
) {
  const queries: { table: string; calls: [string, unknown[]][] }[] = [];
  const from = vi.fn((table: string) => {
    const calls: [string, unknown[]][] = [];
    queries.push({ table, calls });
    const q: Record<string, unknown> = {};
    for (const method of ['select', 'eq', 'in', 'is', 'or', 'neq', 'gt', 'order', 'limit']) {
      q[method] = (...args: unknown[]) => {
        calls.push([method, args]);
        return q;
      };
    }
    q.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => {
      if (table === 'users') {
        return Promise.resolve(options.users ?? { data: [], error: null }).then(res, rej);
      }
      if (options.failChanges) {
        return Promise.resolve({ data: null, error: { message: 'permission denied' } }).then(
          res,
          rej,
        );
      }
      const arg = (name: string) => calls.find(([method]) => method === name)?.[1];
      const eqs = calls.filter(([method]) => method === 'eq').map(([, args]) => args);
      const ids = (arg('in')?.[1] ?? []) as string[];
      const after = arg('gt')?.[1] as string;
      const limit = arg('limit')?.[0] as number;
      const matching = changes
        .filter((row) => eqs.every(([column, value]) => row[column as keyof ChangeRow] === value))
        .filter((row) => ids.includes(row.inventory_item_id))
        .filter((row) => row.inference_result_id === null)
        .filter(
          (row) =>
            row.transfer_id !== null ||
            row.undo_of_change_id !== null ||
            COMMUTING_SOURCES.includes(row.source),
        )
        .filter((row) => row.quantity_delta !== 0)
        .filter((row) => row.created_at > after)
        .sort((a, b) => a.created_at.localeCompare(b.created_at));
      return Promise.resolve({
        data: matching.slice(0, limit),
        error: null,
        count: matching.length,
      }).then(res, rej);
    };
    return q;
  });
  return { sb: { from } as never, from, queries };
}

beforeEach(() => vi.clearAllMocks());

describe('sinceReadingItemIds', () => {
  it('names each item the card would change once, in lower case', () => {
    expect(
      sinceReadingItemIds(
        review({
          deltas: [
            delta({ inventoryItemId: SOAP.toUpperCase(), suggestedInventoryItemId: RICE }),
            delta({ suggestedInventoryItemId: SOAP }),
            delta({ suggestedInventoryItemId: null }),
          ],
          catalogChoiceId: RICE,
        }),
      ),
    ).toEqual([SOAP, RICE]);
  });
});

describe('loadSinceReading', () => {
  it('reads each card from its own reading, the commuting changes made without a camera', async () => {
    const { sb, queries } = makeSb([change()]);

    const byReading = await loadSinceReading(sb, 'org-1', [review()]);

    const read = queries.find(({ table }) => table === 'inventory_changes')!.calls;
    expect(read).toEqual([
      [
        'select',
        [
          'inventory_item_id, created_at, created_by, source, quantity_delta, transfer_id, undo_of_change_id',
          { count: 'exact' },
        ],
      ],
      ['eq', ['organization_id', 'org-1']],
      ['in', ['inventory_item_id', [SOAP]]],
      ['is', ['inference_result_id', null]],
      [
        'or',
        [
          'transfer_id.not.is.null,undo_of_change_id.not.is.null,source.in.(purchased,grant_funded,vendor_delivery,internal_transfer,transfer,customer_return,return,sample,kitchen_use,waste)',
        ],
      ],
      ['neq', ['quantity_delta', 0]],
      // The earlier of capture and receipt.
      ['gt', ['created_at', '2026-10-21T10:00:00.000Z']],
      ['order', ['created_at', { ascending: true }]],
      ['limit', [SINCE_READING_MAX_LINES]],
    ]);
    expect(byReading.get('reading-1')).toEqual({
      entries: [
        {
          inventoryItemId: SOAP,
          delta: 24,
          source: 'vendor_delivery',
          transfer: false,
          at: '2026-10-21T10:20:00.000Z',
          actor: null,
        },
      ],
      total: 1,
    });
  });

  it('never lets an old, busy card crowd out a newer card’s change', async () => {
    // Fourteen days of moves for Rice since an old reading, then today’s Soap
    // delivery: each card reads its own first five and counts the rest.
    const riceMoves = Array.from({ length: 210 }, (_, index) =>
      change({
        inventory_item_id: RICE,
        created_at: new Date(
          Date.parse('2026-10-07T09:00:00.000Z') + index * 3_600_000,
        ).toISOString(),
        source: 'internal_transfer',
        quantity_delta: -1,
      }),
    );
    const { sb } = makeSb([...riceMoves, change()]);
    const rice = review({
      resultId: 'old-rice',
      capturedAt: '2026-10-07T08:00:00.000Z',
      receivedAt: '2026-10-07T08:00:02.000Z',
      deltas: [delta({ suggestedInventoryItemId: RICE, label: 'Rice' })],
    });

    const byReading = await loadSinceReading(sb, 'org-1', [rice, review()]);

    expect(byReading.get('reading-1')?.entries).toEqual([
      expect.objectContaining({ inventoryItemId: SOAP, delta: 24 }),
    ]);
    expect(byReading.get('old-rice')?.entries).toHaveLength(SINCE_READING_MAX_LINES);
    expect(byReading.get('old-rice')?.total).toBe(210);
  });

  it('names the people who recorded the changes, in one read for the page', async () => {
    const { sb, queries } = makeSb([change()], {
      users: { data: [{ id: ANA, name: 'Ana', email: 'ana@example.com' }], error: null },
    });
    const byReading = await loadSinceReading(sb, 'org-1', [review()]);
    expect(queries.filter(({ table }) => table === 'users')).toHaveLength(1);
    expect(byReading.get('reading-1')?.entries[0]?.actor).toBe('Ana');
  });

  it('reads nothing for cards tied to no item', async () => {
    const { sb, from } = makeSb([]);
    const byReading = await loadSinceReading(sb, 'org-1', [
      review({ deltas: [delta({ suggestedInventoryItemId: null })] }),
    ]);
    expect(byReading.size).toBe(0);
    expect(from).not.toHaveBeenCalled();
  });

  it('answers without a list, never an error, when a read fails', async () => {
    const { sb } = makeSb([change()], { failChanges: true });
    await expect(loadSinceReading(sb, 'org-1', [review()])).resolves.toEqual(new Map());
    expect(logger.warn).toHaveBeenCalledWith(
      'since-reading changes unread; this card shows no list',
      expect.objectContaining({ subsystem: 'web:inventory', resultId: 'reading-1' }),
    );
  });

  it('still lists the changes when the names cannot be read', async () => {
    const { sb } = makeSb([change()], {
      users: { data: null, error: { message: 'permission denied' } },
    });
    const byReading = await loadSinceReading(sb, 'org-1', [review()]);
    expect(byReading.get('reading-1')?.entries[0]?.actor).toBeNull();
  });
});

describe('withSinceReading', () => {
  it('sets the list only on a card that has one', () => {
    const since = { entries: [], total: 0 };
    expect(withSinceReading(review(), new Map([['reading-1', since]]))).not.toHaveProperty(
      'sinceReading',
    );
    expect(withSinceReading(review(), new Map())).not.toHaveProperty('sinceReading');
  });
});
