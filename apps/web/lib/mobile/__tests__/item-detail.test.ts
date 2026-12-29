import type { MobileInventoryItem } from '@procuremate/shared-types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TimelineEvent } from '@/lib/inventory/timeline';

const loadItemVerdictsMock = vi.hoisted(() => vi.fn());
const loadPendingReviewCountsMock = vi.hoisted(() => vi.fn());
const loadItemTimelineMock = vi.hoisted(() => vi.fn());
const loadShopExtrasMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/buy/reorder-board-load', () => ({
  loadItemVerdicts: loadItemVerdictsMock,
}));
vi.mock('@/lib/mobile/pending-counts', () => ({
  loadPendingReviewCounts: loadPendingReviewCountsMock,
}));
vi.mock('@/lib/inventory/timeline-load', () => ({
  loadItemTimeline: loadItemTimelineMock,
}));
vi.mock('@/lib/buy/shop-extras-load', () => ({
  loadShopExtras: loadShopExtrasMock,
}));

import { buildMobileItemDetail } from '../item-detail';
import { loadMobileItemDetail } from '../item-detail-load';

const item: MobileInventoryItem = {
  id: '11111111-1111-4111-8111-111111111111',
  canonicalItemId: '22222222-2222-4222-8222-222222222222',
  displayName: 'Nitrile gloves',
  unit: 'boxes',
  category: 'PPE',
  brand: null,
  quantityOnHand: 8,
  par: 12,
  status: 'getting_low',
  verdict: 'move',
  building: { id: '33333333-3333-4333-8333-333333333333', name: 'Main' },
  room: { id: '44444444-4444-4444-8444-444444444444', name: 'Supply' },
  pendingReviewCount: 1,
  conflictOpenId: null,
  lastUpdatedAt: '2026-07-29T12:00:00.000Z',
};

const timeline: TimelineEvent[] = [
  {
    id: 'change-1',
    at: '2026-07-29T12:00:00.000Z',
    type: 'consumed',
    delta: -2,
    before: 10,
    after: 8,
    source: 'manual',
    actorName: 'Alex',
    roomName: 'Supply',
    note: null,
    flagged: false,
    undoable: false,
  },
];

function makeClient(inventoryRow: Record<string, unknown> | null) {
  const calls: { table: string; method: string; args: unknown[] }[] = [];
  const from = vi.fn((table: string) => {
    const builder: Record<string, unknown> = {};
    for (const method of ['select', 'eq', 'is', 'order', 'limit'] as const) {
      builder[method] = vi.fn((...args: unknown[]) => {
        calls.push({ table, method, args });
        return builder;
      });
    }
    builder.maybeSingle = vi.fn(() => {
      calls.push({ table, method: 'maybeSingle', args: [] });
      if (table === 'inventory_items') {
        return Promise.resolve({ data: inventoryRow, error: null });
      }
      return Promise.resolve({ data: null, error: null });
    });
    return builder;
  });
  return { client: { from } as never, calls };
}

function sourceRow(): Record<string, unknown> {
  return {
    id: item.id,
    canonical_item_id: item.canonicalItemId,
    display_name: item.displayName,
    unit: item.unit,
    category: item.category,
    brand: item.brand,
    quantity_on_hand: item.quantityOnHand,
    reorder_point: item.par,
    room_id: item.room?.id ?? null,
    last_updated_at: item.lastUpdatedAt,
    rooms: {
      id: item.room?.id,
      name: item.room?.name,
      location_id: item.building?.id,
      building: item.building,
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  loadItemVerdictsMock.mockResolvedValue(new Map([[item.id, item.verdict]]));
  loadPendingReviewCountsMock.mockResolvedValue(new Map([[item.id, item.pendingReviewCount]]));
  loadItemTimelineMock.mockResolvedValue(timeline);
  loadShopExtrasMock.mockResolvedValue(new Map());
});

describe('buildMobileItemDetail', () => {
  it('returns null for a missing offer and never synthesizes unsupported analytics', () => {
    const detail = buildMobileItemDetail({ item, timeline, bestOffer: null });

    expect(detail.bestOffer).toBeNull();
    expect(detail.recentActivity).toEqual([
      {
        id: 'change-1',
        at: '2026-07-29T12:00:00.000Z',
        label: 'Consumed',
        detail: '-2 boxes · Manual adjustment · by Alex · Supply',
        undoable: false,
      },
    ]);
    expect(detail).not.toHaveProperty('burnRate');
    expect(detail).not.toHaveProperty('runOutDate');
    expect(detail).not.toHaveProperty('savings');
    expect(detail).not.toHaveProperty('argusInsight');
  });

  it('passes through a real best offer without inventing pricing fields', () => {
    const detail = buildMobileItemDetail({
      item,
      timeline: [],
      bestOffer: {
        vendorName: 'Acme Medical',
        unitPrice: 4.25,
        sourceUrl: 'https://vendor.example/gloves',
      },
    });

    expect(detail.bestOffer).toEqual({
      vendorName: 'Acme Medical',
      unitPrice: 4.25,
      sourceUrl: 'https://vendor.example/gloves',
    });
  });

  it('copies undoable through so the phone never guesses which rows it may undo', () => {
    const change = timeline[0];
    if (!change) throw new Error('expected a timeline fixture event');
    const detail = buildMobileItemDetail({
      item,
      timeline: [
        { ...change, id: 'c1', undoable: true },
        { ...change, id: 'c2', undoable: false },
      ],
      bestOffer: null,
    });
    expect(detail.recentActivity.map((a) => [a.id, a.undoable])).toEqual([
      ['c1', true],
      ['c2', false],
    ]);
  });

  it('names the camera on an automatic change in the existing detail line, adding no field', () => {
    const change = timeline[0];
    if (!change) throw new Error('expected a timeline fixture event');
    const detail = buildMobileItemDetail({
      item,
      timeline: [
        {
          ...change,
          source: 'camera',
          actorName: null,
          automatic: { camera: 'Supply' },
        },
      ],
      bestOffer: null,
    });
    expect(detail.recentActivity).toEqual([
      {
        id: 'change-1',
        at: '2026-07-29T12:00:00.000Z',
        label: 'Consumed',
        detail: '-2 boxes · Updated automatically by Supply',
        undoable: false,
      },
    ]);
  });

  it('keeps the room when the camera that made the change is no longer named for it', () => {
    const change = timeline[0];
    if (!change) throw new Error('expected a timeline fixture event');
    const detail = buildMobileItemDetail({
      item,
      timeline: [{ ...change, source: 'camera', actorName: null, automatic: { camera: 'Pantry' } }],
      bestOffer: null,
    });
    expect(detail.recentActivity[0]?.detail).toBe(
      '-2 boxes · Updated automatically by Pantry · Supply',
    );
  });
});

describe('loadMobileItemDetail', () => {
  it('returns null before dependent reads for a foreign or removed item', async () => {
    const { client, calls } = makeClient(null);

    await expect(loadMobileItemDetail(client, 'org-1', item.id)).resolves.toBeNull();

    expect(calls).toContainEqual({
      table: 'inventory_items',
      method: 'eq',
      args: ['organization_id', 'org-1'],
    });
    expect(calls).toContainEqual({
      table: 'inventory_items',
      method: 'is',
      args: ['removed_at', null],
    });
    expect(loadItemTimelineMock).not.toHaveBeenCalled();
    expect(loadShopExtrasMock).not.toHaveBeenCalled();
  });

  it('uses the ordinary org-scoped client for timeline, verdict, review, conflict, and offers', async () => {
    const { client, calls } = makeClient(sourceRow());
    loadShopExtrasMock.mockResolvedValue(
      new Map([
        [
          item.canonicalItemId,
          {
            hasVendors: true,
            min: 4.25,
            bestVendor: 'Acme Medical',
            bestUrl: 'https://vendor.example/gloves',
          },
        ],
      ]),
    );

    const detail = await loadMobileItemDetail(client, 'org-1', item.id);

    expect(loadItemTimelineMock).toHaveBeenCalledWith(client, 'org-1', item.id);
    expect(loadItemVerdictsMock).toHaveBeenCalledWith(client, 'org-1');
    expect(loadPendingReviewCountsMock).toHaveBeenCalledWith(client, 'org-1');
    expect(loadShopExtrasMock).toHaveBeenCalledWith(client, 'org-1');
    expect(calls).toContainEqual({
      table: 'inventory_conflicts',
      method: 'eq',
      args: ['organization_id', 'org-1'],
    });
    expect(calls).toContainEqual({
      table: 'inventory_conflicts',
      method: 'eq',
      args: ['inventory_item_id', item.id],
    });
    expect(detail).toMatchObject({
      item: {
        id: item.id,
        verdict: 'move',
        pendingReviewCount: 1,
      },
      bestOffer: {
        vendorName: 'Acme Medical',
        unitPrice: 4.25,
        sourceUrl: 'https://vendor.example/gloves',
      },
    });
  });

  it('fails closed when the timeline org guard loses the item during the read', async () => {
    const { client } = makeClient(sourceRow());
    loadItemTimelineMock.mockResolvedValue(null);

    await expect(loadMobileItemDetail(client, 'org-1', item.id)).resolves.toBeNull();
  });
});
