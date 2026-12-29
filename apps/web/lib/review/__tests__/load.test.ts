import type { Mock } from 'vitest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addFromReadingOffer,
  type PendingInferenceReview,
} from '@/lib/inventory/pending-inference';
import { PREDATES_STARTING_STOCK } from '@/lib/review/guidance';

const mocks = vi.hoisted(() => ({
  getPendingInferenceReviewPageForOrg: vi.fn(),
  readUndecidedInRooms: vi.fn(),
}));
vi.mock('@/lib/inventory/reads', () => ({
  getPendingInferenceReviewPageForOrg: mocks.getPendingInferenceReviewPageForOrg,
  readUndecidedInRooms: mocks.readUndecidedInRooms,
  PENDING_INFERENCE_PAGE_SIZE: 10,
}));
vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
const { logger } = await import('@/lib/logger');

import {
  loadMobileReviewItem,
  loadMobileReviewPage,
  loadPendingInferenceReview,
  loadInferenceReviewTargets,
  ReviewQueueUnavailableError,
} from '../load';

const INFERENCE_ID = '11111111-1111-4111-8111-111111111111';
const EVENT_ID = '22222222-2222-4222-8222-222222222222';
const ITEM_ID = '33333333-3333-4333-8333-333333333333';
const ROOM_ID = '44444444-4444-4444-8444-444444444444';
const CAMERA_ID = '55555555-5555-4555-8555-555555555555';
const REMOVED_ITEM_ID = '66666666-6666-4666-8666-666666666666';

/** The web page size the mock above declares; both streams page by it. */
const PAGE_SIZE = 10;

const review: PendingInferenceReview = {
  resultId: INFERENCE_ID,
  cameraId: CAMERA_ID,
  cameraLabel: 'Supply',
  roomId: ROOM_ID,
  roomName: 'Supply',
  capturedAt: '2026-09-01T10:00:00.000Z',
  thumbnailUrl: 'https://signed.example/evidence.jpg',
  thumbnailPath: 'org-1/evidence.jpg',
  deltas: [
    {
      sourceIndex: 0,
      inventoryItemId: ITEM_ID,
      suggestedInventoryItemId: null,
      label: 'Gloves',
      signedQuantity: -2,
      confidence: 0.8,
      unitName: null,
      packaging: null,
      matchScore: null,
      ambiguous: false,
      needsItemChoice: false,
      directionConflict: false,
    },
  ],
  issues: [],
  activityNote: null,
  localEvidence: null,
  unidentified: false,
  countUnchecked: false,
  reviewContext: null,
  catalogStatus: null,
  cameraProduct: null,
  catalogChoiceId: null,
  catalogStampReason: null,
  receivedAt: null,
  sameProductPending: false,
  oneTapSettlesAt: null,
};

const inferencePage = {
  reviews: [review],
  page: 1,
  pageSize: PAGE_SIZE,
  total: 1,
  cameras: [],
  mayHaveMore: false,
};

/** The raw `inference_results` row the single-record read selects. */
const inferenceRow = {
  id: INFERENCE_ID,
  camera_id: CAMERA_ID,
  source_room_id: ROOM_ID,
  captured_at: '2026-09-01T10:00:00.000Z',
  thumbnail_url: null,
  thumbnail_path: 'org-1/evidence.jpg',
  pending_deltas: [
    {
      source_index: 0,
      inventory_item_id: ITEM_ID,
      class_name: 'Gloves',
      quantity: -2,
      confidence: 0.8,
    },
  ],
  summary: { event_type: 'shelf_change' },
};

const eventRow = {
  id: EVENT_ID,
  camera_id: CAMERA_ID,
  triggered_at: '2026-09-01T11:00:00.000Z',
  snapshot_url: 'https://snapshots.example/1.jpg',
  detections: [
    { inventory_item_id: ITEM_ID, quantity: 2, confidence: 0.7 },
    { inventory_item_id: null, quantity: 1, confidence: 0.3 },
  ],
};

/** `count` distinct event rows, ids padded so they stay valid uuids. */
function eventRows(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    ...eventRow,
    id: String(index).padStart(8, '0') + '-2222-4222-8222-222222222222',
  }));
}

interface FakeQuery {
  select: Mock;
  eq: Mock;
  not: Mock;
  gte: Mock;
  or: Mock;
  in: Mock;
  is: Mock;
  order: Mock;
  limit: Mock;
  range: Mock;
  neq: Mock;
  gt: Mock;
  maybeSingle: Mock;
}

interface Result {
  data?: unknown;
  count?: number;
  error: unknown;
}

/**
 * A PostgREST-like builder: chainable, awaitable, and recording every filter.
 * `maybeSingle` narrows a list result to its first row, as PostgREST does. One
 * builder answers a table's rows read AND its head count, so a `camera_events`
 * result carries both `data` and `count`.
 */
function query(result: Result): FakeQuery {
  const q: Record<string, unknown> = {};
  for (const method of [
    'select',
    'eq',
    'not',
    'gte',
    'or',
    'in',
    'is',
    'order',
    'limit',
    'range',
    'neq',
    'gt',
  ]) {
    q[method] = vi.fn(() => q);
  }
  const list: unknown[] | null = Array.isArray(result.data) ? (result.data as unknown[]) : null;
  q.maybeSingle = vi.fn(() =>
    Promise.resolve({ data: list ? (list[0] ?? null) : result.data, error: result.error }),
  );
  q.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
    Promise.resolve(result).then(res, rej);
  return q as unknown as FakeQuery;
}

function storage(options: { unsignable?: boolean } = {}) {
  return {
    from: vi.fn(() => ({
      createSignedUrls: vi.fn((paths: string[]) =>
        Promise.resolve({
          data: paths.map((path) =>
            options.unsignable
              ? { path: null, signedUrl: '', error: 'Object not found' }
              : { path, signedUrl: 'https://signed.example/' + path, error: null },
          ),
          error: null,
        }),
      ),
    })),
  };
}

function makeSb(tables: Record<string, Result>, options: { unsignable?: boolean } = {}) {
  const queries: Record<string, FakeQuery> = {};
  for (const [table, result] of Object.entries(tables)) queries[table] = query(result);
  const from = vi.fn((table: string) => {
    const q = queries[table];
    if (!q) throw new Error('unexpected table read: ' + table);
    return q;
  });
  const bucket = storage(options);
  const rpc = vi.fn().mockResolvedValue({ data: [], error: null });
  return { sb: { from, storage: bucket, rpc } as never, from, queries, storage: bucket, rpc };
}

function defaultTables(overrides: Record<string, Result> = {}) {
  return {
    camera_events: { data: [eventRow], count: 1, error: null },
    cameras: {
      data: [{ id: CAMERA_ID, label: 'Old camera name', rooms: { name: 'Supply' } }],
      error: null,
    },
    inventory_items: {
      data: [{ id: ITEM_ID, display_name: 'Gloves', room_id: ROOM_ID }],
      error: null,
    },
    rooms: { data: [{ id: ROOM_ID, name: 'Supply' }], error: null },
    inference_results: { data: inferenceRow, error: null },
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getPendingInferenceReviewPageForOrg.mockResolvedValue(inferencePage);
});

describe('loadMobileReviewPage', () => {
  it('rejects an unread inference queue even when the webcam half succeeds', async () => {
    mocks.getPendingInferenceReviewPageForOrg.mockResolvedValue({
      ...inferencePage,
      reviews: [],
      total: 0,
      readFailed: true,
    });
    const { sb } = makeSb(defaultTables());

    await expect(loadMobileReviewPage(sb, 'org-1', 1)).rejects.toBeInstanceOf(
      ReviewQueueUnavailableError,
    );
  });

  it('rejects before looking up targets or mapping a failed inference page', async () => {
    mocks.getPendingInferenceReviewPageForOrg.mockResolvedValue({
      ...inferencePage,
      readFailed: true,
    });
    const { sb, from } = makeSb({ camera_events: { data: [], count: 0, error: null } });

    await expect(loadMobileReviewPage(sb, 'org-1', 1)).rejects.toBeInstanceOf(
      ReviewQueueUnavailableError,
    );
    expect(from).not.toHaveBeenCalledWith('inventory_items');
  });

  it('reads the webcam page oldest first with an id tie-breaker', async () => {
    const { sb, queries } = makeSb(defaultTables());
    await loadMobileReviewPage(sb, 'org-1', 2);
    expect(queries.camera_events?.order.mock.calls).toEqual([
      ['triggered_at', { ascending: true }],
      ['id', { ascending: true }],
    ]);
    expect(queries.camera_events?.range).toHaveBeenCalledWith(PAGE_SIZE, 2 * PAGE_SIZE - 1);
  });

  it('merges both camera paths into one page, oldest first', async () => {
    const { sb, queries } = makeSb(defaultTables());

    const page = await loadMobileReviewPage(sb, 'org-1', 1);

    expect(mocks.getPendingInferenceReviewPageForOrg).toHaveBeenCalledWith(sb, 'org-1', 1);
    expect(page.items.map((item) => item.id)).toEqual([INFERENCE_ID, EVENT_ID]);
    expect(page.total).toBe(2);
    expect(page.nextCursor).toBeNull();
    const webcam = page.items.find((item) => item.source === 'camera_event');
    expect(webcam).toMatchObject({ source: 'camera_event', cameraLabel: 'Supply' });
    // A webcam event's room is the room of its detected items.
    expect(webcam?.roomId).toBe(ROOM_ID);
    expect(webcam?.roomName).toBe('Supply');
    expect(queries.inventory_items?.in).toHaveBeenCalledWith('id', [ITEM_ID]);
    expect(queries.rooms?.in).toHaveBeenCalledWith('id', [ROOM_ID]);
  });

  it('drops a detection no one can decide, keeping the surviving index', async () => {
    // The second detection names no item; `getPendingDetectionsForOrg` skips it
    // on the web, so the phone must not offer it as "Unidentified item".
    const { sb } = makeSb(defaultTables());

    const page = await loadMobileReviewPage(sb, 'org-1', 1);

    expect(page.items.find((item) => item.source === 'camera_event')?.changes).toHaveLength(1);
    expect(page.items.find((item) => item.source === 'camera_event')?.changes[0]).toMatchObject({
      changeIndex: 0,
      itemName: 'Gloves',
    });
  });

  it('drops a zero-quantity detection the decision schema would refuse', async () => {
    // Mirrors `pending-inference.ts`: a zero can never move stock, and the
    // phone's approve schema rejects it, so offering it would be a confirm that
    // can only fail. A missing quantity is the same nothing.
    const { sb } = makeSb(
      defaultTables({
        camera_events: {
          data: [
            {
              ...eventRow,
              detections: [
                { inventory_item_id: ITEM_ID, quantity: 0, confidence: 0.9 },
                { inventory_item_id: ITEM_ID, confidence: 0.9 },
                { inventory_item_id: ITEM_ID, quantity: 3, confidence: 0.7 },
              ],
            },
          ],
          count: 1,
          error: null,
        },
      }),
    );

    const page = await loadMobileReviewPage(sb, 'org-1', 1);

    expect(page.items.find((item) => item.source === 'camera_event')?.changes).toHaveLength(1);
    expect(page.items.find((item) => item.source === 'camera_event')?.changes[0]).toMatchObject({
      changeIndex: 2,
      quantity: 3,
    });
  });

  it('drops an event whose detections are all zero-quantity', async () => {
    const { sb } = makeSb(
      defaultTables({
        camera_events: {
          data: [
            {
              ...eventRow,
              detections: [{ inventory_item_id: ITEM_ID, quantity: 0, confidence: 0.9 }],
            },
          ],
          count: 1,
          error: null,
        },
      }),
    );

    const page = await loadMobileReviewPage(sb, 'org-1', 1);

    expect(page.items.map((item) => item.id)).toEqual([INFERENCE_ID]);
  });

  it('drops an event whose only item has been soft-removed', async () => {
    const { sb, queries } = makeSb(
      defaultTables({
        camera_events: {
          data: [
            {
              ...eventRow,
              detections: [{ inventory_item_id: REMOVED_ITEM_ID, quantity: 2, confidence: 0.7 }],
            },
          ],
          count: 1,
          error: null,
        },
        // The `removed_at is null` filter is what makes this come back empty.
        inventory_items: { data: [], error: null },
      }),
    );

    const page = await loadMobileReviewPage(sb, 'org-1', 1);

    expect(queries.inventory_items?.is).toHaveBeenCalledWith('removed_at', null);
    expect(page.items.map((item) => item.id)).toEqual([INFERENCE_ID]);
  });

  it('reads only reviewable, photo-backed, in-retention webcam events for this org', async () => {
    const { sb, queries } = makeSb(defaultTables());

    await loadMobileReviewPage(sb, 'org-1', 1);

    const events = queries.camera_events;
    expect(events?.eq).toHaveBeenCalledWith('organization_id', 'org-1');
    expect(events?.eq).toHaveBeenCalledWith('status', 'needs_review');
    expect(events?.not).toHaveBeenCalledWith('snapshot_url', 'is', null);
    expect(events?.gte).toHaveBeenCalledWith('created_at', expect.any(String));
    for (const table of ['cameras', 'inventory_items', 'rooms']) {
      expect(queries[table]?.eq).toHaveBeenCalledWith('organization_id', 'org-1');
    }
  });

  it('pages the webcam stream by the same page and size as the inference stream', async () => {
    const { sb, queries } = makeSb(defaultTables());

    await loadMobileReviewPage(sb, 'org-1', 1);
    expect(queries.camera_events?.range).toHaveBeenCalledWith(0, PAGE_SIZE - 1);

    vi.clearAllMocks();
    mocks.getPendingInferenceReviewPageForOrg.mockResolvedValue({ ...inferencePage, page: 2 });
    await loadMobileReviewPage(sb, 'org-1', 2);
    expect(queries.camera_events?.range).toHaveBeenCalledWith(PAGE_SIZE, 2 * PAGE_SIZE - 1);
    expect(queries.camera_events?.limit).not.toHaveBeenCalled();
  });

  it('carries webcam events on every page and counts the backlog on every page', async () => {
    const { sb, queries } = makeSb(
      defaultTables({ camera_events: { data: [eventRow], count: 12, error: null } }),
    );
    mocks.getPendingInferenceReviewPageForOrg.mockResolvedValue({ ...inferencePage, page: 2 });

    const page = await loadMobileReviewPage(sb, 'org-1', 2);

    // Page 2 runs the rows read AND the head count.
    expect(queries.camera_events?.select).toHaveBeenCalledTimes(2);
    expect(queries.camera_events?.select).toHaveBeenCalledWith('id', {
      count: 'exact',
      head: true,
    });
    expect(page.items.map((item) => item.id)).toEqual([INFERENCE_ID, EVENT_ID]);
    // The head count, not this page's slice — the total must not shrink under
    // a reader who paged forward.
    expect(page.total).toBe(13);
  });

  it('says there may be more when the webcam page is full', async () => {
    const { sb } = makeSb(
      defaultTables({ camera_events: { data: eventRows(PAGE_SIZE), count: 25, error: null } }),
    );

    const page = await loadMobileReviewPage(sb, 'org-1', 1);

    expect(page.nextCursor).toBe('2');
    expect(page.total).toBe(26);
  });

  it('says there may be more when the inference page is full', async () => {
    mocks.getPendingInferenceReviewPageForOrg.mockResolvedValue({
      ...inferencePage,
      reviews: Array.from({ length: PAGE_SIZE }, (_, index) => ({
        ...review,
        resultId: String(index).padStart(8, '0') + '-1111-4111-8111-111111111111',
      })),
      total: PAGE_SIZE,
    });
    const { sb } = makeSb(defaultTables({ camera_events: { data: [], count: 0, error: null } }));

    const page = await loadMobileReviewPage(sb, 'org-1', 1);

    expect(page.nextCursor).toBe('2');
  });

  it('measures a full webcam page on the rows returned, not the events that survived', async () => {
    // Every row here is undecidable (soft-removed item), so no event survives —
    // but the page WAS full, and a dropped event must not hide that.
    const { sb } = makeSb(
      defaultTables({
        camera_events: { data: eventRows(PAGE_SIZE), count: 30, error: null },
        inventory_items: { data: [], error: null },
      }),
    );

    const page = await loadMobileReviewPage(sb, 'org-1', 1);

    expect(page.items.map((item) => item.id)).toEqual([INFERENCE_ID]);
    expect(page.nextCursor).toBe('2');
  });

  it('continues over a filtered empty inference page beyond the aggregate cap', async () => {
    mocks.getPendingInferenceReviewPageForOrg.mockResolvedValue({
      ...inferencePage,
      reviews: [],
      page: 101,
      total: 1000,
      mayHaveMore: true,
      hasNextPage: true,
    });
    const { sb } = makeSb(defaultTables({ camera_events: { data: [], count: 0, error: null } }));

    const page = await loadMobileReviewPage(sb, 'org-1', 101);

    expect(page.items).toEqual([]);
    expect(page.nextCursor).toBe('102');
  });

  it('ends the feed after the raw continuation ends instead of paging forever', async () => {
    // The web read's `mayHaveMore` means its 1000-row backlog cap was hit — a
    // property of the whole backlog, true on EVERY page — not "another page
    // exists". Past the last real page it must not keep minting cursors.
    mocks.getPendingInferenceReviewPageForOrg.mockResolvedValue({
      ...inferencePage,
      reviews: [],
      page: 101,
      total: 1000,
      mayHaveMore: true,
      hasNextPage: false,
    });
    const { sb } = makeSb(defaultTables({ camera_events: { data: [], count: 0, error: null } }));

    const page = await loadMobileReviewPage(sb, 'org-1', 101);

    expect(page.items).toEqual([]);
    expect(page.nextCursor).toBeNull();
  });

  it('propagates a webcam read failure instead of quietly shrinking the queue', async () => {
    const { sb } = makeSb(
      defaultTables({ camera_events: { data: null, error: { message: 'events read failed' } } }),
    );

    await expect(loadMobileReviewPage(sb, 'org-1', 1)).rejects.toThrow('events read failed');
  });
});

describe('inference target lookup on both handheld entry points', () => {
  it('loads names for catalog-only holds as well as delta targets', async () => {
    const held = {
      ...review,
      deltas: [],
      holds: [
        { inventoryItemId: ITEM_ID, kind: 'earlier_waiting' as const, blockingResultId: null },
      ],
    };
    const { sb, queries } = makeSb(
      defaultTables({
        inventory_items: {
          data: [
            { id: ITEM_ID, display_name: 'Room gloves', room_id: ROOM_ID, quantity_on_hand: 7 },
          ],
          error: null,
        },
      }),
    );
    const targets = await loadInferenceReviewTargets(sb, 'org-1', [held]);
    expect(queries.inventory_items?.eq).toHaveBeenCalledWith('organization_id', 'org-1');
    expect(queries.inventory_items?.is).toHaveBeenCalledWith('removed_at', null);
    expect(queries.inventory_items?.in).toHaveBeenCalledWith('id', [ITEM_ID]);
    expect(targets.get(ITEM_ID)?.name).toBe('Room gloves');
  });

  it.each(['page', 'deep_link'] as const)(
    'reads the current room count for the %s shelf-count sentence',
    async (surface) => {
      const quantityEvidence = {
        kind: 'individual',
        packages_moved: 2,
        units_per_package: 1,
        label_text: '',
        before: 5,
        after: 3,
      } as const;
      mocks.getPendingInferenceReviewPageForOrg.mockResolvedValue({
        ...inferencePage,
        reviews: [{ ...review, catalogChoiceId: ITEM_ID, quantityEvidence }],
      });
      const { sb, queries } = makeSb(
        defaultTables({
          camera_events: { data: [], count: 0, error: null },
          inventory_items: {
            data: [{ id: ITEM_ID, display_name: 'Gloves', room_id: ROOM_ID, quantity_on_hand: 7 }],
            error: null,
          },
          inference_results: {
            data: {
              ...inferenceRow,
              summary: {
                ...inferenceRow.summary,
                quantity_evidence: quantityEvidence,
                catalog_selection: { status: 'matched', inventory_item_id: ITEM_ID },
              },
            },
            error: null,
          },
        }),
      );
      const item =
        surface === 'page'
          ? (await loadMobileReviewPage(sb, 'org-1', 1)).items[0]
          : await loadMobileReviewItem(sb, 'org-1', 'inference_result', INFERENCE_ID);
      expect(queries.inventory_items?.select).toHaveBeenCalledWith(
        'id, display_name, room_id, quantity_on_hand',
      );
      expect(item?.question).toContain(
        'The camera counted 5 on the shelf before this; Gloves’s count is 7.',
      );
      expect(item?.issues).toEqual([]);
      expect(item?.changes[0]?.willApply).toBe(true);
    },
  );

  const observedLabel = 'ACME Rice';
  const suggestedReview: PendingInferenceReview = {
    ...review,
    deltas: review.deltas.map((delta) => ({
      ...delta,
      inventoryItemId: null,
      suggestedInventoryItemId: ITEM_ID,
      label: observedLabel,
    })),
  };
  const tables = (inventory: Result) =>
    defaultTables({
      camera_events: { data: [], count: 0, error: null },
      inventory_items: inventory,
      inference_results: {
        data: {
          ...inferenceRow,
          pending_deltas: [
            {
              ...inferenceRow.pending_deltas[0],
              inventory_item_id: null,
              suggested_inventory_item_id: ITEM_ID,
              class_name: observedLabel,
            },
          ],
        },
        error: null,
      },
    });
  async function read(
    surface: 'page' | 'deep_link',
    sb: Parameters<typeof loadMobileReviewItem>[0],
  ) {
    mocks.getPendingInferenceReviewPageForOrg.mockResolvedValue({
      ...inferencePage,
      reviews: [suggestedReview],
    });
    return surface === 'page'
      ? (await loadMobileReviewPage(sb, 'org-1', 1)).items[0]
      : await loadMobileReviewItem(sb, 'org-1', 'inference_result', INFERENCE_ID);
  }

  it.each(['page', 'deep_link'] as const)(
    'loads the current target name for %s with org and active-row filters',
    async (surface) => {
      const { sb, queries } = makeSb(
        tables({
          data: [
            {
              id: ITEM_ID,
              display_name: 'Pantry rice bags',
              room_id: ROOM_ID,
            },
          ],
          error: null,
        }),
      );
      const item = await read(surface, sb);
      expect(queries.inventory_items?.eq).toHaveBeenCalledWith('organization_id', 'org-1');
      expect(queries.inventory_items?.is).toHaveBeenCalledWith('removed_at', null);
      expect(queries.inventory_items?.in).toHaveBeenCalledWith('id', [ITEM_ID]);
      expect(item?.changes[0]).toMatchObject({
        itemName: 'Pantry rice bags',
        suggestedItemId: ITEM_ID,
        changeIndex: 0,
        quantity: -2,
        direction: 'remove',
        needsItemChoice: false,
        willApply: true,
      });
      expect(item?.question).toBe(`Camera read: ${observedLabel}`);
    },
  );

  it.each([
    ['page', 'removed'],
    ['deep_link', 'removed'],
    ['page', 'moved'],
    ['deep_link', 'moved'],
  ] as const)(
    'withholds stale-target confirmation for %s after an item was %s',
    async (surface, reason) => {
      const { sb } = makeSb(
        tables({
          data:
            reason === 'removed'
              ? []
              : [
                  {
                    id: ITEM_ID,
                    display_name: 'Pantry rice bags',
                    room_id: 'another-room',
                  },
                ],
          error: null,
        }),
      );
      expect((await read(surface, sb))?.changes[0]).toMatchObject({
        itemName: observedLabel,
        inventoryItemId: null,
        suggestedItemId: null,
        quantity: -2,
        needsItemChoice: true,
        willApply: false,
      });
    },
  );

  it.each(['page', 'deep_link'] as const)(
    'does not silently trust a target when the %s lookup fails',
    async (surface) => {
      const { sb } = makeSb(tables({ data: null, error: { message: 'target lookup failed' } }));
      await expect(read(surface, sb)).rejects.toThrow('target lookup failed');
    },
  );

  it('bounds page target queries and resolves only the requested candidates', async () => {
    const ids = Array.from(
      { length: 101 },
      (_, index) => `${String(index).padStart(8, '0')}-3333-4333-8333-333333333333`,
    );
    mocks.getPendingInferenceReviewPageForOrg.mockResolvedValue({
      ...inferencePage,
      reviews: [
        {
          ...review,
          deltas: ids.map((id, sourceIndex) => ({
            ...review.deltas[0],
            sourceIndex,
            inventoryItemId: id,
          })),
        },
      ],
    });
    const { sb, queries } = makeSb(
      defaultTables({
        camera_events: { data: [], count: 0, error: null },
        inventory_items: { data: [], error: null },
      }),
    );
    await loadMobileReviewPage(sb, 'org-1', 1);
    expect(queries.inventory_items?.in.mock.calls).toEqual([
      ['id', ids.slice(0, 100)],
      ['id', ids.slice(100)],
    ]);
  });
});

describe('loadMobileReviewItem', () => {
  it('reads one inference record directly, signing its evidence photo', async () => {
    const { sb, queries } = makeSb(defaultTables());

    const item = await loadMobileReviewItem(sb, 'org-1', 'inference_result', INFERENCE_ID);

    const results = queries.inference_results;
    expect(results?.eq).toHaveBeenCalledWith('organization_id', 'org-1');
    expect(results?.eq).toHaveBeenCalledWith('id', INFERENCE_ID);
    expect(results?.eq).toHaveBeenCalledWith('status', 'needs_review');
    // The shared constant, never a copy: the local copy this module used to
    // keep had drifted to `text-v1` alone, hiding semantic-v1 questions the
    // queue page listed.
    expect(results?.or).toHaveBeenCalledWith(
      expect.stringMatching(
        /^summary->>contract.in.\(text-v1,semantic-v1\),and\(thumbnail_path.not.is.null,created_at.gte./,
      ),
    );
    expect(results?.gte).not.toHaveBeenCalled();
    expect(item).toMatchObject({
      id: INFERENCE_ID,
      source: 'inference_result',
      cameraLabel: 'Supply',
      roomName: 'Supply',
      imageUrl: 'https://signed.example/org-1/evidence.jpg',
    });
    expect(item?.changes[0]).toMatchObject({ itemName: 'Gloves', quantity: -2 });
    // Never a page-1 filter: a record past the first page must still resolve.
    expect(mocks.getPendingInferenceReviewPageForOrg).not.toHaveBeenCalled();
  });

  it.each(['inference_result', 'camera_event'] as const)(
    'uses the current room name for a %s after a room rename',
    async (source) => {
      const id = source === 'inference_result' ? INFERENCE_ID : EVENT_ID;
      for (const name of ['Supply', 'Main pantry']) {
        const { sb } = makeSb(
          defaultTables({
            cameras: {
              data: [{ id: CAMERA_ID, label: 'Old camera name', rooms: { name } }],
              error: null,
            },
          }),
        );
        const item = await loadMobileReviewItem(sb, 'org-1', source, id);
        expect(item?.cameraLabel).toBe(name);
      }
    },
  );

  it('returns null when the record is no longer awaiting review', async () => {
    const { sb } = makeSb(defaultTables({ inference_results: { data: null, error: null } }));

    await expect(
      loadMobileReviewItem(sb, 'org-1', 'inference_result', INFERENCE_ID),
    ).resolves.toBeNull();
  });

  it('returns null for a record whose content is not a human decision', async () => {
    const { sb } = makeSb(
      defaultTables({
        inference_results: {
          data: { ...inferenceRow, summary: { event_type: 'no_change' } },
          error: null,
        },
      }),
    );

    await expect(
      loadMobileReviewItem(sb, 'org-1', 'inference_result', INFERENCE_ID),
    ).resolves.toBeNull();
  });

  it('hides — and reports at error — a record whose evidence image is gone', async () => {
    const { sb } = makeSb(defaultTables(), { unsignable: true });

    await expect(
      loadMobileReviewItem(sb, 'org-1', 'inference_result', INFERENCE_ID),
    ).resolves.toBeNull();
    // Error, like the page read: evidence that should exist and cannot be
    // signed is a lost object, not a soft condition.
    expect(logger.error).toHaveBeenCalledWith(
      'camera review items hidden: evidence image unavailable in storage',
      expect.objectContaining({ orgId: 'org-1', resultId: INFERENCE_ID }),
    );
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('reads one webcam event by id through the same predicate, unpaged', async () => {
    const { sb, queries } = makeSb(defaultTables());

    const item = await loadMobileReviewItem(sb, 'org-1', 'camera_event', EVENT_ID);

    expect(queries.camera_events?.eq).toHaveBeenCalledWith('id', EVENT_ID);
    expect(queries.camera_events?.eq).toHaveBeenCalledWith('status', 'needs_review');
    expect(queries.camera_events?.range).not.toHaveBeenCalled();
    expect(item).toMatchObject({ id: EVENT_ID, source: 'camera_event', roomName: 'Supply' });
  });

  it('returns null for a webcam event that is gone, or left with nothing decidable', async () => {
    const gone = makeSb(defaultTables({ camera_events: { data: [], error: null } }));
    await expect(
      loadMobileReviewItem(gone.sb, 'org-1', 'camera_event', EVENT_ID),
    ).resolves.toBeNull();

    const undecidable = makeSb(defaultTables({ inventory_items: { data: [], error: null } }));
    await expect(
      loadMobileReviewItem(undecidable.sb, 'org-1', 'camera_event', EVENT_ID),
    ).resolves.toBeNull();
  });
});

describe('loadPendingInferenceReview holds', () => {
  const semanticRow = {
    ...inferenceRow,
    thumbnail_path: null,
    summary: {
      contract: 'semantic-v1',
      event_type: 'product_change',
      review_reason: 'semantic_policy_not_accepted',
    },
  };

  it('loads holds for a semantic reading still awaiting review, without guessing a page', async () => {
    const { sb, rpc, queries } = makeSb(
      defaultTables({ inference_results: { data: semanticRow, error: null } }),
    );
    rpc.mockResolvedValue({
      data: [
        {
          result_id: INFERENCE_ID,
          inventory_item_id: ITEM_ID,
          hold: 'earlier_waiting',
          blocking_result_id: EVENT_ID,
        },
      ],
      error: null,
    });
    const result = await loadPendingInferenceReview(sb, 'org-1', INFERENCE_ID);
    expect(queries.inference_results?.eq).toHaveBeenCalledWith('status', 'needs_review');
    expect(rpc).toHaveBeenCalledExactlyOnceWith('camera_review_holds', {
      p_result_ids: [INFERENCE_ID],
    });
    expect(result?.holds).toEqual([
      {
        inventoryItemId: ITEM_ID,
        kind: 'earlier_waiting',
        blockingResultId: EVENT_ID,
        blockingPage: null,
      },
    ]);
  });

  it.each(['photo', 'text-v1', 'gone', 'no_change'])(
    'does not request holds for a %s record',
    async (kind) => {
      const data =
        kind === 'gone'
          ? null
          : kind === 'photo'
            ? inferenceRow
            : {
                ...semanticRow,
                summary:
                  kind === 'text-v1'
                    ? { contract: 'text-v1', event_type: 'shelf_change' }
                    : { contract: 'semantic-v1', event_type: 'no_change' },
              };
      const { sb, rpc } = makeSb(defaultTables({ inference_results: { data, error: null } }));
      await loadPendingInferenceReview(sb, 'org-1', INFERENCE_ID);
      expect(rpc).not.toHaveBeenCalled();
    },
  );

  it('still returns the semantic card when the advisory holds read fails', async () => {
    const { sb, rpc } = makeSb(
      defaultTables({ inference_results: { data: semanticRow, error: null } }),
    );
    rpc.mockResolvedValue({ data: null, error: { message: 'permission denied' } });
    const result = await loadPendingInferenceReview(sb, 'org-1', INFERENCE_ID);
    expect(result?.resultId).toBe(INFERENCE_ID);
    expect(result?.holds).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ subsystem: 'web:inventory', readings: 1 }),
    );
  });
});

describe('loadPendingInferenceReview and the room’s last shelf count', () => {
  const EPOCH = '9b2f4a1e-5c3d-4e6f-8a7b-0c1d2e3f4a5b';
  const AREA = `monitoring-v1:${ROOM_ID}:0:0:500000000:500000000`;
  const counted = (embed: unknown) =>
    defaultTables({
      rooms: { data: [{ id: ROOM_ID, name: 'Supply', camera_stock_state: embed }], error: null },
      inference_results: {
        data: { ...inferenceRow, monitoring_config_revision: AREA },
        error: null,
      },
    });

  it('reads the reading’s revision and the room’s count, and flags a reading the count includes', async () => {
    const { sb, queries } = makeSb(counted({ capture_epoch: EPOCH }));
    const result = await loadPendingInferenceReview(sb, 'org-1', INFERENCE_ID);
    expect(queries.inference_results?.select).toHaveBeenCalledWith(
      expect.stringContaining('monitoring_config_revision'),
    );
    expect(queries.rooms?.select).toHaveBeenCalledWith(
      'id, name, camera_stock_state(capture_epoch)',
    );
    expect(result?.issues).toEqual([PREDATES_STARTING_STOCK]);
  });

  it('reads the count from a list-shaped embed too', async () => {
    const { sb } = makeSb(counted([{ capture_epoch: EPOCH }]));
    const result = await loadPendingInferenceReview(sb, 'org-1', INFERENCE_ID);
    expect(result?.issues).toEqual([PREDATES_STARTING_STOCK]);
  });

  it('leaves a room never counted, and a reading after the count, unflagged', async () => {
    for (const tables of [
      counted(null),
      counted({ capture_epoch: null }),
      defaultTables({
        rooms: {
          data: [{ id: ROOM_ID, name: 'Supply', camera_stock_state: { capture_epoch: EPOCH } }],
          error: null,
        },
        inference_results: {
          data: { ...inferenceRow, monitoring_config_revision: `${AREA}:stock:${EPOCH}` },
          error: null,
        },
      }),
    ]) {
      const { sb } = makeSb(tables);
      const result = await loadPendingInferenceReview(sb, 'org-1', INFERENCE_ID);
      expect(result?.issues).toEqual([]);
    }
  });
});

describe('what was recorded since a reading, on the phone only', () => {
  const sinceTables = () =>
    defaultTables({
      inventory_changes: {
        data: [
          {
            inventory_item_id: ITEM_ID,
            created_at: '2026-09-01T10:20:00.000Z',
            created_by: 'user-ana',
            source: 'vendor_delivery',
            quantity_delta: 24,
            transfer_id: null,
          },
        ],
        error: null,
      },
      users: { data: [{ id: 'user-ana', name: 'Ana', email: 'ana@example.com' }], error: null },
    });
  const SENTENCE =
    'Recorded since the camera saw this: +24 delivered 20 min later by Ana. If this is the same stock, tap Dismiss.';

  it('says it in the question of a page card, reading only changes made without a camera', async () => {
    const { sb, queries } = makeSb(sinceTables());
    const page = await loadMobileReviewPage(sb, 'org-1', 1);
    expect(queries.inventory_changes?.is).toHaveBeenCalledWith('inference_result_id', null);
    expect(queries.inventory_changes?.in).toHaveBeenCalledWith('inventory_item_id', [ITEM_ID]);
    const item = page.items.find((entry) => entry.id === INFERENCE_ID);
    expect(item?.question).toContain(SENTENCE);
    expect(item?.issues).toEqual([]);
  });

  it('says it in the question of one record', async () => {
    const { sb } = makeSb(sinceTables());
    const item = await loadMobileReviewItem(sb, 'org-1', 'inference_result', INFERENCE_ID);
    expect(item?.question).toContain(SENTENCE);
  });

  it('is not read for the web queue, Argus or the card extras', async () => {
    const { sb, from } = makeSb(sinceTables());
    const review = await loadPendingInferenceReview(sb, 'org-1', INFERENCE_ID);
    expect(review?.resultId).toBe(INFERENCE_ID);
    expect(review).not.toHaveProperty('sinceReading');
    expect(from).not.toHaveBeenCalledWith('inventory_changes');
  });

  it('keeps the phone card when the read fails', async () => {
    const { sb } = makeSb(
      defaultTables({ inventory_changes: { data: null, error: { message: 'permission denied' } } }),
    );
    const item = await loadMobileReviewItem(sb, 'org-1', 'inference_result', INFERENCE_ID);
    expect(item?.id).toBe(INFERENCE_ID);
    expect(item?.question ?? '').not.toContain('Recorded since');
  });
});

describe('loadPendingInferenceReview with the room check', () => {
  it('uses a recent cloud receipt even when a buffered capture is old', async () => {
    const created_at = new Date().toISOString();
    const tables: Record<string, Result> = defaultTables();
    tables.inference_results = {
      data: [
        {
          ...inferenceRow,
          created_at,
          thumbnail_path: null,
          pending_deltas: [
            { source_index: 0, class_name: 'New soap', quantity: 2, unit_name: 'bottle' },
          ],
          summary: {
            contract: 'semantic-v1',
            event_type: 'product_change',
            review_reason: 'semantic_policy_not_accepted',
            catalog_selection: {
              contract: 'room-catalog-v1',
              status: 'not_on_list',
              inventory_item_id: null,
            },
            semantic: {
              product: {
                name: 'New soap',
                brand: '',
                variant: '',
                size: '',
                package_type: 'bottle',
              },
              quantity: 2,
              quantity_basis: 'package_count',
              direction: 'added',
            },
            review: { item_name: 'New soap', quantity: 2, direction: 'added' },
          },
        },
      ],
      count: 1,
      error: null,
    };
    mocks.readUndecidedInRooms.mockResolvedValue([]);
    const { sb, queries } = makeSb(tables);
    const loaded = await loadPendingInferenceReview(sb, 'org-1', INFERENCE_ID, {
      sameProductCheck: true,
    });
    expect(queries.inference_results!.select).toHaveBeenCalledWith(
      expect.stringContaining('captured_at, created_at'),
    );
    expect(loaded).toMatchObject({ receivedAt: created_at, sameProductPending: true });
    expect(loaded?.oneTapSettlesAt).toBe(new Date(Date.parse(created_at) + 180_000).toISOString());
    expect(addFromReadingOffer(loaded!)).not.toMatchObject({ ask: 'confirm_added' });
  });

  it('reads the room’s waiting readings beside the record, so the card knows what else waits', async () => {
    mocks.readUndecidedInRooms.mockResolvedValue([{ id: INFERENCE_ID, source_room_id: ROOM_ID }]);
    const { sb } = makeSb(defaultTables());

    const review = await loadPendingInferenceReview(sb, 'org-1', INFERENCE_ID, {
      sameProductCheck: true,
    });

    expect(mocks.readUndecidedInRooms).toHaveBeenCalledWith(sb, 'org-1', [ROOM_ID]);
    expect(review?.sameProductPending).toBe(false);
  });

  it('holds the one tap back when another reading waits in the room, or the read failed', async () => {
    const { sb } = makeSb(defaultTables());
    mocks.readUndecidedInRooms.mockResolvedValue([
      { id: INFERENCE_ID, source_room_id: ROOM_ID },
      { id: EVENT_ID, source_room_id: ROOM_ID },
    ]);
    expect(
      (await loadPendingInferenceReview(sb, 'org-1', INFERENCE_ID, { sameProductCheck: true }))
        ?.sameProductPending,
    ).toBe(true);
    mocks.readUndecidedInRooms.mockResolvedValue(null);
    expect(
      (await loadPendingInferenceReview(sb, 'org-1', INFERENCE_ID, { sameProductCheck: true }))
        ?.sameProductPending,
    ).toBeNull();
  });

  it('reads nothing more without the check, as every other caller asks', async () => {
    const { sb } = makeSb(defaultTables());

    const review = await loadPendingInferenceReview(sb, 'org-1', INFERENCE_ID);

    expect(mocks.readUndecidedInRooms).not.toHaveBeenCalled();
    expect(review?.sameProductPending).toBeNull();
  });
});

describe('loadPendingInferenceReview for a caller that shows no picture', () => {
  const textRow = {
    ...inferenceRow,
    thumbnail_path: null,
    summary: { contract: 'text-v1', event_type: 'shelf_change' },
  };

  it('reads a text-contract record as every caller does, signing nothing', async () => {
    const { sb, storage } = makeSb(
      defaultTables({ inference_results: { data: textRow, error: null } }),
    );

    const review = await loadPendingInferenceReview(sb, 'org-1', INFERENCE_ID, {
      sameProductCheck: true,
      textContractOnly: true,
    });

    expect(review).toMatchObject({ resultId: INFERENCE_ID, roomName: 'Supply' });
    expect(storage.from).not.toHaveBeenCalled();
  });

  it('never signs a photo-backed record’s evidence it would not show', async () => {
    const { sb, from, storage } = makeSb(defaultTables());

    await expect(
      loadPendingInferenceReview(sb, 'org-1', INFERENCE_ID, {
        sameProductCheck: true,
        textContractOnly: true,
      }),
    ).resolves.toBeNull();

    expect(storage.from).not.toHaveBeenCalled();
    // Nothing more is read for it either: no camera, room or waiting readings.
    expect(from.mock.calls.map((call) => call[0])).toEqual(['inference_results']);
    expect(mocks.readUndecidedInRooms).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });
});
