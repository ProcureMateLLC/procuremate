function chain(result: unknown) {
  const obj: Record<string, unknown> = {
    select: () => obj,
    eq: () => obj,
    not: () => obj,
    or: () => obj,
    gte: () => obj,
    order: () => obj,
    range: () => obj,
    limit: () => obj,
    in: () => obj,
    then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
      Promise.resolve(result).then(res, rej),
  };
  return obj;
}

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  getPendingDetectionsForOrg,
  getInventoryItem,
  getPendingInferenceReviewPageForOrg,
  listInventoryCategories,
  listLiveInventoryRows,
  PENDING_INFERENCE_PAGE_SIZE,
  reviewCardItemOf,
  readPendingInRooms,
  readUndecidedInRooms,
} from '../reads';
import { KEYSET_PAGE_SIZE } from '@/lib/supabase/read-all-pages';
import type { PendingInferenceReview } from '../pending-inference';

vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
const { logger } = await import('@/lib/logger');

describe('getInventoryItem', () => {
  it('selects the row without an invalid vendors embed (PM-280)', async () => {
    // maybeSingle (not single): getInventoryItem returns null for a removed /
    // merged / transferred-away row so the route can answer 404 instead of 500.
    const maybeSingle = vi
      .fn()
      .mockResolvedValue({ data: { id: 'i1', primary_vendor: 'Costco' }, error: null });
    const select = vi.fn().mockReturnThis();
    const supabaseMock = {
      from: vi.fn(() => ({
        select,
        eq: vi.fn().mockReturnThis(),
        is: vi.fn().mockReturnThis(),
        maybeSingle,
      })),
    };

    const data = await getInventoryItem(supabaseMock as never, 'o1', 'i1');

    // The select must not embed `vendors(...)` — there is no FK for it, which
    // made PostgREST throw a schema-cache relationship error on every call.
    expect(select).toHaveBeenCalledTimes(1);
    expect(select.mock.calls[0]?.[0]).not.toMatch(/vendors\s*\(/);
    expect(data).toMatchObject({ id: 'i1', primary_vendor: 'Costco' });
  });
});

describe('getPendingDetectionsForOrg', () => {
  it('flattens camera_events detections jsonb to a map by inventory_item_id', async () => {
    const supabaseMock = {
      from: vi.fn(() => ({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        not: vi.fn().mockReturnThis(),
        gte: vi.fn().mockReturnThis(),
        order: vi.fn().mockResolvedValue({
          data: [
            {
              id: 'e1',
              triggered_at: '2026-05-22T10:00:00Z',
              snapshot_url: 'https://example.test/s1.jpg',
              detections: [
                { inventory_item_id: 'i1', quantity: 5, confidence: 0.62 },
                { inventory_item_id: 'i2', quantity: 3, confidence: 0.55 },
              ],
            },
            {
              id: 'e2',
              triggered_at: '2026-05-22T11:00:00Z',
              snapshot_url: 'https://example.test/s2.jpg',
              detections: [{ inventory_item_id: 'i1', quantity: 7, confidence: 0.7 }],
            },
          ],
          error: null,
        }),
      })),
    };

    const map = await getPendingDetectionsForOrg(supabaseMock as never, 'o1');

    expect(Object.keys(map).sort()).toEqual(['i1', 'i2']);
    expect(map.i1).toHaveLength(2);
    expect(map.i1?.[0]?.cameraEventId).toBe('e1'); // Oldest first, as the review page promises.
    expect(map.i1?.[1]?.cameraEventId).toBe('e2');
    expect(map.i2).toHaveLength(1);
    expect(map.i2?.[0]?.confidence).toBe(0.55);
  });

  it('keeps equal-time webcam photos in stable event and detection order', async () => {
    const order = vi.fn().mockResolvedValue({
      data: ['e2', 'e1'].map((id) => ({
        id,
        triggered_at: '2026-05-22T10:00:00Z',
        snapshot_url: `https://example.test/${id}.jpg`,
        detections: [
          { inventory_item_id: 'i1', quantity: 5 },
          { inventory_item_id: 'i1', quantity: 3 },
        ],
      })),
      error: null,
    });
    const sb = {
      from: vi.fn(() => ({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        not: vi.fn().mockReturnThis(),
        gte: vi.fn().mockReturnThis(),
        order,
      })),
    };
    const map = await getPendingDetectionsForOrg(sb as never, 'o1');
    expect(order).toHaveBeenCalledWith('triggered_at', { ascending: true });
    expect(map.i1?.map((entry) => [entry.cameraEventId, entry.detectionIndex])).toEqual([
      ['e1', 0],
      ['e1', 1],
      ['e2', 0],
      ['e2', 1],
    ]);
  });

  it('scopes browser-camera detections to one camera when requested', async () => {
    const eq = vi.fn();
    const not = vi.fn();
    const gte = vi.fn();
    const builder: Record<string, unknown> = {
      select: vi.fn(() => builder),
      order: vi.fn().mockResolvedValue({ data: [], error: null }),
    };
    builder.eq = (...args: unknown[]) => (eq(...args), builder);
    builder.not = (...args: unknown[]) => (not(...args), builder);
    builder.gte = (...args: unknown[]) => (gte(...args), builder);
    const supabaseMock = { from: vi.fn(() => builder) };

    await getPendingDetectionsForOrg(supabaseMock as never, 'o1', 'camera-1');

    expect(eq).toHaveBeenCalledWith('organization_id', 'o1');
    expect(eq).toHaveBeenCalledWith('status', 'needs_review');
    expect(eq).toHaveBeenCalledWith('camera_id', 'camera-1');
    // No photo, no review item (PM-457): the read itself refuses photo-less and
    // retention-expired events, so no caller can surface one by accident.
    expect(not).toHaveBeenCalledWith('snapshot_url', 'is', null);
    expect(gte).toHaveBeenCalledWith('created_at', expect.any(String));
  });
});

describe('getPendingInferenceReviewPageForOrg', () => {
  /** A query builder that is chainable AND awaitable, like PostgREST's. */

  /** Storage stub whose batch mint succeeds for every path unless told otherwise. */
  function makeStorage(opts: { failPaths?: string[] } = {}) {
    const failPaths = new Set(opts.failPaths ?? []);
    return {
      from: vi.fn(() => ({
        createSignedUrls: vi.fn((paths: string[]) =>
          Promise.resolve({
            data: paths.map((path) =>
              failPaths.has(path)
                ? { path: null, signedUrl: '', error: 'Object not found' }
                : { path, signedUrl: `https://signed.example/${path}`, error: null },
            ),
            error: null,
          }),
        ),
      })),
    };
  }

  function makeSb(opts: {
    mainResult?: unknown;
    throwOnMain?: boolean;
    storage?: ReturnType<typeof makeStorage>;
  }) {
    const { mainResult = { data: [], error: null }, throwOnMain = false } = opts;
    return {
      storage: opts.storage ?? makeStorage(),
      from: vi.fn((table: string) => {
        if (table === 'cameras' || table === 'rooms') return chain({ data: [], error: null });
        return {
          select: () => {
            if (throwOnMain) {
              return {
                eq: () => ({
                  eq: () => ({
                    order: () => ({
                      limit: () => {
                        throw new Error('transport exploded');
                      },
                    }),
                  }),
                }),
              };
            }
            return chain(mainResult);
          },
        };
      }),
    };
  }

  beforeEach(() => {
    vi.mocked(logger.error).mockClear();
  });

  it('returns the page with evidence URLs minted up front', async () => {
    // Guards against over-catching: a healthy read must still return real data —
    // and every card must open with its photo already loadable (PM-457).
    const sb = makeSb({
      mainResult: {
        data: [
          {
            id: 'r1',
            camera_id: 'c1',
            source_room_id: null,
            captured_at: '2026-08-07T00:00:00Z',
            thumbnail_url: null,
            thumbnail_path: 'org/o1/c1/r1.jpg',
            pending_deltas: [
              { quantity: -2, class_name: 'Gloves', confidence: 0.7, matched: true },
            ],
          },
        ],
        error: null,
      },
    });

    const page = await getPendingInferenceReviewPageForOrg(sb as never, 'o1', 1);

    expect(page.total).toBe(1);
    expect(page.pageSize).toBe(PENDING_INFERENCE_PAGE_SIZE);
    expect(page.reviews[0]?.thumbnailUrl).toBe('https://signed.example/org/o1/c1/r1.jpg');
    expect(page).not.toHaveProperty('readFailed');
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('flags a reading the room’s last shelf count already includes', async () => {
    const epoch = '9b2f4a1e-5c3d-4e6f-8a7b-0c1d2e3f4a5b';
    const area = 'monitoring-v1:room-1:0:0:500000000:500000000';
    const reading = (id: string, revision: string) => ({
      id,
      camera_id: 'c1',
      source_room_id: 'room-1',
      captured_at: '2026-08-07T00:00:00Z',
      created_at: '2026-08-07T00:00:05Z',
      thumbnail_url: null,
      thumbnail_path: null,
      monitoring_config_revision: revision,
      pending_deltas: [
        {
          source_index: 0,
          suggested_inventory_item_id: 'item-1',
          class_name: 'Soap',
          quantity: -1,
        },
      ],
      summary: { contract: 'semantic-v1', review_reason: 'semantic_policy_not_accepted' },
    });
    const selects: Record<string, unknown[]> = {};
    const sb = {
      storage: makeStorage(),
      rpc: vi.fn().mockResolvedValue({ data: [], error: null }),
      from: vi.fn((table: string) => {
        const query = chain(
          table === 'inference_results'
            ? {
                data: [reading('before', area), reading('after', `${area}:stock:${epoch}`)],
                error: null,
              }
            : table === 'rooms'
              ? {
                  data: [
                    { id: 'room-1', name: 'Supply', camera_stock_state: { capture_epoch: epoch } },
                  ],
                  error: null,
                }
              : { data: [], error: null },
        );
        query.select = (...args: unknown[]) => ((selects[table] ??= args), query);
        return query;
      }),
    };

    const page = await getPendingInferenceReviewPageForOrg(sb as never, 'o1', 1);

    expect(String(selects.inference_results?.[0])).toContain('monitoring_config_revision');
    expect(selects.rooms?.[0]).toBe('id, name, camera_stock_state(capture_epoch)');
    expect(
      Object.fromEntries(page.reviews.map((review) => [review.resultId, review.issues])),
    ).toEqual({
      before: [
        'This happened before the shelf was last counted, so that count already includes it. Say nothing changed to close it.',
      ],
      after: [],
    });
  });

  it('leaves what was recorded since a reading to the phone, which alone shows it', async () => {
    const sb = {
      storage: makeStorage(),
      rpc: vi.fn().mockResolvedValue({ data: [], error: null }),
      from: vi.fn((table: string) => {
        const query = chain(
          table === 'inference_results'
            ? {
                data: [
                  {
                    id: 'early',
                    camera_id: 'c1',
                    source_room_id: 'room-1',
                    captured_at: '2026-10-21T10:00:00.000Z',
                    created_at: '2026-10-21T10:00:00.000Z',
                    thumbnail_url: null,
                    thumbnail_path: null,
                    pending_deltas: [
                      {
                        source_index: 0,
                        suggested_inventory_item_id: 'item-1',
                        class_name: 'Soap',
                        quantity: 24,
                      },
                    ],
                    summary: {
                      contract: 'semantic-v1',
                      review_reason: 'semantic_policy_not_accepted',
                    },
                  },
                ],
                error: null,
              }
            : { data: [], error: null },
        );
        query.is = () => query;
        return query;
      }),
    };

    const page = await getPendingInferenceReviewPageForOrg(sb as never, 'o1', 1);

    expect(page.reviews.map((review) => review.resultId)).toEqual(['early']);
    expect(page.reviews[0]).not.toHaveProperty('sinceReading');
    expect(sb.from).not.toHaveBeenCalledWith('inventory_changes');
  });

  it('admits photo-backed rows and text-contract questions, and nothing else (PM-457/PM-452)', async () => {
    // The evidence rule is pushed into SQL so no caller can surface a
    // photo-less imagery-era row by accident — while a PM-449 text-contract
    // question, which never had a photo, surfaces on its content.
    const or = vi.fn();
    const gte = vi.fn();
    const result = { data: [], error: null };
    const query = chain(result);
    query.or = (...args: unknown[]) => (or(...args), query);
    query.gte = (...args: unknown[]) => (gte(...args), query);
    const sb = {
      storage: makeStorage(),
      from: vi.fn((table: string) =>
        table === 'inference_results' ? query : chain({ data: [], error: null }),
      ),
    };

    await getPendingInferenceReviewPageForOrg(sb as never, 'o1', 1);

    expect(or).toHaveBeenCalledWith(
      expect.stringMatching(
        /^summary->>contract\.in\.\(text-v1,semantic-v1\),and\(thumbnail_path\.not\.is\.null,created_at\.gte\..+\)$/,
      ),
    );
    expect(gte).not.toHaveBeenCalled();
  });

  it('returns a text-contract question without a photo, with nothing to sign', async () => {
    const sb = makeSb({
      mainResult: {
        data: [
          {
            id: 'r-text',
            camera_id: 'c1',
            source_room_id: null,
            captured_at: '2026-08-07T00:00:00Z',
            thumbnail_url: null,
            thumbnail_path: null,
            summary: {
              event_type: 'unresolved_activity',
              contract: 'text-v1',
              display_text: 'Someone took something from this shelf.',
            },
            pending_deltas: [
              {
                quantity: 0,
                class_name: 'Unidentified grab',
                confidence: 0,
                inventory_delta_direction: 'none',
              },
            ],
          },
        ],
        error: null,
      },
    });

    const page = await getPendingInferenceReviewPageForOrg(sb as never, 'o1', 1);

    expect(page.total).toBe(1);
    expect(page.reviews[0]?.thumbnailUrl).toBeNull();
    expect(page.reviews[0]?.activityNote).toMatch(/took something/);
    expect(logger.error).not.toHaveBeenCalled();
  });

  /** A camera reading waiting for a person, as apply_semantic_camera_result parks it. */
  const waitingReading = {
    id: 'r-wait',
    camera_id: 'c1',
    source_room_id: null,
    captured_at: '2026-10-18T10:00:00Z',
    thumbnail_url: null,
    thumbnail_path: null,
    summary: {
      contract: 'semantic-v1',
      review_reason: 'semantic_policy_not_accepted',
      review: { item_name: 'Acme Rice', quantity: 1, direction: 'taken' },
    },
    pending_deltas: [
      {
        source_index: 0,
        class_name: 'Acme Rice',
        quantity: -1,
        quantity_basis: 'package_count',
        unit_name: 'bag',
        suggested_inventory_item_id: 'item-1',
      },
    ],
  };

  it('reads the backlog oldest first, the order one item’s readings are answered in', async () => {
    const order = vi.fn();
    const sb = makeSb({ mainResult: { data: [], error: null } });
    const from = sb.from;
    sb.from = vi.fn((table: string) => {
      const query = from(table) as { select: () => Record<string, unknown> };
      if (table !== 'inference_results') return query;
      return {
        select: () => {
          const built = query.select();
          built.order = (...args: unknown[]) => {
            order(...args);
            return built;
          };
          return built;
        },
      };
    });

    await getPendingInferenceReviewPageForOrg(sb as never, 'o1', 1);

    expect(order).toHaveBeenCalledWith('captured_at', { ascending: true });
    expect(order).toHaveBeenCalledWith('id', { ascending: true });
  });

  it('asks the database which readings are held before the tap', async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: [
        {
          result_id: 'r-wait',
          inventory_item_id: 'item-1',
          hold: 'earlier_waiting',
          blocking_result_id: 'r-first',
        },
        // Anything else the read might answer is never shown.
        {
          result_id: 'r-wait',
          inventory_item_id: 'item-2',
          hold: 'other',
          blocking_result_id: null,
        },
      ],
      error: null,
    });
    const sb = { ...makeSb({ mainResult: { data: [waitingReading], error: null } }), rpc };

    const page = await getPendingInferenceReviewPageForOrg(sb as never, 'o1', 1);

    expect(rpc).toHaveBeenCalledWith('camera_review_holds', { p_result_ids: ['r-wait'] });
    expect(page.reviews[0]?.holds).toEqual([
      {
        inventoryItemId: 'item-1',
        kind: 'earlier_waiting',
        blockingResultId: 'r-first',
        // Not in this queue (still being read, or another camera's): no page.
        blockingPage: null,
      },
    ]);
  });

  it('names the page an earlier blocking reading is on', async () => {
    // Eleven waiting readings, oldest first: the first is on page 1, the last on page 2.
    const backlog = Array.from({ length: PENDING_INFERENCE_PAGE_SIZE + 1 }, (_, index) => ({
      ...waitingReading,
      id: `r-${index}`,
      captured_at: `2026-10-18T10:${String(index).padStart(2, '0')}:00Z`,
    }));
    const rpc = vi.fn().mockResolvedValue({
      data: [
        {
          result_id: `r-${PENDING_INFERENCE_PAGE_SIZE}`,
          inventory_item_id: 'item-1',
          hold: 'earlier_waiting',
          blocking_result_id: 'r-0',
        },
      ],
      error: null,
    });
    const sb = { ...makeSb({ mainResult: { data: backlog, error: null } }), rpc };

    const page = await getPendingInferenceReviewPageForOrg(sb as never, 'o1', 2);

    expect(page.reviews.map((review) => review.resultId)).toEqual([
      `r-${PENDING_INFERENCE_PAGE_SIZE}`,
    ]);
    expect(page.reviews[0]?.holds).toEqual([
      {
        inventoryItemId: 'item-1',
        kind: 'earlier_waiting',
        blockingResultId: 'r-0',
        blockingPage: 1,
      },
    ]);
  });

  it('keeps the queue when the holds read fails, with no hold on any card', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: null, error: { message: 'PGRST202' } });
    const sb = { ...makeSb({ mainResult: { data: [waitingReading], error: null } }), rpc };

    const page = await getPendingInferenceReviewPageForOrg(sb as never, 'o1', 1);

    expect(page.reviews).toHaveLength(1);
    expect(page.reviews[0]?.holds).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(
      'camera review holds unread; cards show no hold before the tap',
      expect.objectContaining({ orgId: 'o1', readings: 1 }),
    );
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('retries a transient holds read while preserving the queue and its hold', async () => {
    const rpc = vi
      .fn()
      .mockResolvedValueOnce({
        data: null,
        error: { code: 'PGRST202', message: 'function missing from schema cache' },
      })
      .mockResolvedValueOnce({
        data: [
          {
            result_id: 'r-wait',
            inventory_item_id: 'item-1',
            hold: 'superseded',
            blocking_result_id: null,
          },
        ],
        error: null,
      });
    const sb = { ...makeSb({ mainResult: { data: [waitingReading], error: null } }), rpc };
    const page = await getPendingInferenceReviewPageForOrg(sb as never, 'o1', 1);
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(page.reviews[0]?.holds).toEqual([
      {
        inventoryItemId: 'item-1',
        kind: 'superseded',
        blockingResultId: null,
        blockingPage: null,
      },
    ]);
  });

  it('drops a row whose evidence image is gone from storage, and says so', async () => {
    // The retention cron can prune a snapshot while its result still waits for
    // review. Signing then fails — the card must be dropped, never rendered
    // blank.
    const sb = makeSb({
      storage: makeStorage({ failPaths: ['org/o1/c1/pruned.jpg'] }),
      mainResult: {
        data: [
          {
            id: 'pruned',
            camera_id: 'c1',
            source_room_id: null,
            captured_at: '2026-08-07T00:00:00Z',
            thumbnail_url: null,
            thumbnail_path: 'org/o1/c1/pruned.jpg',
            pending_deltas: [
              { quantity: -2, class_name: 'Gloves', confidence: 0.7, matched: true },
            ],
            summary: { event_type: 'shelf_change' },
          },
        ],
        error: null,
      },
    });

    const page = await getPendingInferenceReviewPageForOrg(sb as never, 'o1', 1);

    expect(page.reviews).toEqual([]);
    expect(logger.error).toHaveBeenCalledWith(
      'camera review items hidden: evidence image unavailable in storage',
      expect.objectContaining({ hidden: 1, resultIds: ['pruned'] }),
    );
  });

  it('scopes helper reviews to one camera before counting and paging', async () => {
    const eq = vi.fn();
    const result = { data: [], error: null };
    const query = chain(result);
    query.eq = (...args: unknown[]) => {
      eq(...args);
      return query;
    };
    const sb = {
      from: vi.fn((table: string) =>
        table === 'inference_results' ? query : chain({ data: [], error: null }),
      ),
    };

    await getPendingInferenceReviewPageForOrg(sb as never, 'o1', 1, 'camera-1');

    expect(eq).toHaveBeenCalledWith('organization_id', 'o1');
    expect(eq).toHaveBeenCalledWith('status', 'needs_review');
    expect(eq).toHaveBeenCalledWith('camera_id', 'camera-1');
  });

  it('counts the whole backlog per camera, sorted noisiest first', async () => {
    // The Dismiss-all confirmation quotes these numbers, so they must cover the
    // FULL filtered backlog — not just the ten rows on the current page.
    const row = (id: string, cameraId: string) => ({
      id,
      camera_id: cameraId,
      source_room_id: null,
      captured_at: '2026-08-07T00:00:00Z',
      thumbnail_url: null,
      thumbnail_path: `org/o1/${cameraId}/${id}.jpg`,
      pending_deltas: [],
      summary: { event_type: 'unresolved_activity' },
    });
    const data = [
      ...Array.from({ length: 12 }, (_, i) => row(`noisy-${i}`, 'c-noisy')),
      row('quiet-1', 'c-quiet'),
    ];
    const sb = {
      storage: makeStorage(),
      from: vi.fn((table: string) => {
        if (table === 'cameras') {
          return chain({
            data: [
              { id: 'c-noisy', rooms: { name: 'Bathroom cabinet' } },
              { id: 'c-quiet', rooms: { name: 'Supply shelf' } },
            ],
            error: null,
          });
        }
        if (table === 'rooms') return chain({ data: [], error: null });
        return { select: () => chain({ data, error: null }) };
      }),
    };

    const page = await getPendingInferenceReviewPageForOrg(sb as never, 'o1', 1);

    expect(page.total).toBe(13);
    expect(page.mayHaveMore).toBe(false);
    expect(page.cameras).toEqual([
      { id: 'c-noisy', label: 'Bathroom cabinet', total: 12, unidentified: 12 },
      { id: 'c-quiet', label: 'Supply shelf', total: 1, unidentified: 1 },
    ]);
  });

  it('counts unidentified grabs apart from readings that only wait for a person', async () => {
    // The repeat-problem banner names a camera that cannot identify grabs. A
    // reading that names its product and waits on the review policy is the
    // camera working, so it counts toward `total` and never toward this.
    const named = (id: string) => ({
      id,
      camera_id: 'c-shelf',
      source_room_id: null,
      captured_at: '2026-08-07T00:00:01Z',
      thumbnail_url: null,
      thumbnail_path: null,
      pending_deltas: [{ source_index: 0, class_name: 'Acme Rice 1 kg', quantity: -2 }],
      summary: {
        contract: 'semantic-v1',
        event_type: 'product_change',
        review_reason: 'semantic_policy_not_accepted',
        review: { item_name: 'Acme Rice 1 kg', quantity: 2, direction: 'taken' },
      },
    });
    const data = [
      named('named-1'),
      named('named-2'),
      named('named-3'),
      {
        ...named('unresolved-1'),
        captured_at: '2026-08-07T00:00:00Z',
        pending_deltas: [{ quantity: 0 }],
        summary: {
          contract: 'text-v1',
          event_type: 'unresolved_activity',
          review_reason: 'action_unknown',
          display_text: 'Someone took something from this shelf.',
        },
      },
    ];
    const sb = {
      storage: makeStorage(),
      from: vi.fn((table: string) => {
        if (table === 'cameras') {
          return chain({ data: [{ id: 'c-shelf', rooms: { name: 'Supply shelf' } }], error: null });
        }
        if (table === 'rooms') return chain({ data: [], error: null });
        return { select: () => chain({ data, error: null }) };
      }),
    };

    const page = await getPendingInferenceReviewPageForOrg(sb as never, 'o1', 1);

    expect(page.cameras).toEqual([
      { id: 'c-shelf', label: 'Supply shelf', total: 4, unidentified: 1 },
    ]);
  });

  it('counts photo questions over the whole backlog, not the page', async () => {
    // Dismiss-all warns that it discards photo questions nobody has looked at.
    // Photo rows predate every text-contract row, so newest-first they sit past
    // page 1 — the count has to come from the backlog `total` is taken from.
    const textRow = (index: number) => ({
      id: `text-${index}`,
      camera_id: 'c1',
      source_room_id: null,
      captured_at: `2026-09-10T00:00:${String(index).padStart(2, '0')}Z`,
      thumbnail_url: null,
      thumbnail_path: null,
      summary: {
        event_type: 'unresolved_activity',
        contract: 'text-v1',
        display_text: 'Someone took something from this shelf.',
      },
      pending_deltas: [],
    });
    const photoRow = (index: number) => ({
      id: `photo-${index}`,
      camera_id: 'c1',
      source_room_id: null,
      captured_at: '2026-08-20T00:00:00Z',
      thumbnail_url: null,
      thumbnail_path: `org/o1/c1/photo-${index}.jpg`,
      summary: { event_type: 'unresolved_activity' },
      pending_deltas: [],
    });
    const sb = makeSb({
      mainResult: {
        data: [
          ...Array.from({ length: 12 }, (_, i) => textRow(i)),
          ...Array.from({ length: 3 }, (_, i) => photoRow(i)),
        ],
        error: null,
      },
    });

    const page = await getPendingInferenceReviewPageForOrg(sb as never, 'o1', 1);

    expect(page.reviews).toHaveLength(PENDING_INFERENCE_PAGE_SIZE);
    expect(page.reviews.every((review) => review.thumbnailPath === null)).toBe(true);
    expect(page.total).toBe(15);
    expect(page.photoTotal).toBe(3);
  });

  it('marks totals as floors once the backlog read fills its cap', async () => {
    // Past PENDING_INFERENCE_READ_LIMIT raw rows, `total` and the per-camera
    // counts are truncated while the dismiss-all sweep is not — the UI needs to
    // say "1000+", not assert an exact number it cannot know.
    const data = Array.from({ length: 1000 }, (_unused, index) => ({
      id: `row-${index}`,
      camera_id: 'c-noisy',
      source_room_id: null,
      captured_at: '2026-08-07T00:00:00Z',
      thumbnail_url: null,
      thumbnail_path: `org/o1/c-noisy/row-${index}.jpg`,
      pending_deltas: [],
      summary: { event_type: 'unresolved_activity' },
    }));
    const sb = {
      storage: makeStorage(),
      from: vi.fn((table: string) => {
        if (table === 'cameras') {
          return chain({
            data: [{ id: 'c-noisy', rooms: { name: 'Bathroom cabinet' } }],
            error: null,
          });
        }
        if (table === 'rooms') return chain({ data: [], error: null });
        return { select: () => chain({ data, error: null }) };
      }),
    };

    const page = await getPendingInferenceReviewPageForOrg(sb as never, 'o1', 1);

    expect(page.total).toBe(1000);
    expect(page.mayHaveMore).toBe(true);
  });

  it.each([1000, 1001])(
    'pages %i retained questions with bounded reads and an exact stop',
    async (length) => {
      const rows = Array.from({ length }, (_, index) => ({
        id: `row-${index}`,
        camera_id: 'c1',
        source_room_id: null,
        captured_at: '2026-07-01T00:00:00Z',
        thumbnail_path: null,
        pending_deltas: [],
        summary: { contract: 'text-v1', event_type: 'unresolved_activity' },
      }));
      const ranges: number[][] = [];
      const sb = {
        storage: makeStorage(),
        from: vi.fn((table: string) => {
          if (table !== 'inference_results') return chain({ data: [], error: null });
          const query = chain({ data: rows.slice(0, 1000), error: null });
          query.range = (start: number, end: number) => {
            ranges.push([start, end]);
            return chain({ data: rows.slice(start, end + 1), error: null });
          };
          return query;
        }),
      };

      const page = await getPendingInferenceReviewPageForOrg(
        sb as never,
        'o1',
        length === 1000 ? 100 : 101,
      );

      expect(page.reviews.map((review) => review.resultId)).toEqual(
        length === 1000 ? rows.slice(990, 1000).map((row) => row.id) : ['row-1000'],
      );
      expect(page.hasNextPage).toBe(false);
      expect(page.total).toBe(1000);
      expect(page.mayHaveMore).toBe(true);
      expect(ranges).toEqual([[1000, length === 1000 ? 1000 : 1010]]);
    },
  );

  describe('whether another reading of the product is waiting in the room', () => {
    /**
     * A reading of a product put on the shelf: one the room does not list, or
     * (`listed`) one the camera matched to an item already on the list.
     */
    function productRow(
      id: string,
      cameraId: string,
      product: { brand: string; name: string },
      roomId = 'room-1',
      listed = false,
    ) {
      const label = `${product.brand} ${product.name}`;
      return {
        id,
        camera_id: cameraId,
        source_room_id: roomId,
        captured_at: `2026-08-07T00:00:0${id.length % 10}Z`,
        created_at: '2026-08-07T00:00:10Z',
        thumbnail_url: null,
        thumbnail_path: null,
        pending_deltas: [{ source_index: 0, class_name: label, quantity: 2, unit_name: 'bottle' }],
        summary: {
          contract: 'semantic-v1',
          event_type: 'product_change',
          review_reason: 'semantic_policy_not_accepted',
          semantic: {
            product: { ...product, variant: '', size: '', package_type: 'bottle' },
            quantity: 2,
            quantity_basis: 'package_count',
            direction: 'added',
          },
          catalog_selection: {
            contract: 'room-catalog-v1',
            status: listed ? 'matched' : 'not_on_list',
            inventory_item_id: listed ? '5f910126-0000-4000-8000-0000000000aa' : null,
          },
          review: { item_name: label, quantity: 2, direction: 'added' },
        },
      };
    }
    const MINT = { brand: 'Listerine', name: 'Cool Mint' };
    const RICE = { brand: 'Acme', name: 'Brown Rice' };

    /** Answers the queue read first and the page rooms' read second, recording both. */
    function queueSb(
      backlog: unknown[],
      roomRead: unknown = { data: [], error: null },
      pendingRead: unknown = { data: [], error: null },
    ) {
      const reads: { eq: unknown[][]; in: unknown[][] }[] = [];
      const sb = {
        storage: makeStorage(),
        from: vi.fn((table: string) => {
          if (table === 'rooms') {
            return chain({ data: [{ id: 'room-1', name: 'Supply room' }], error: null });
          }
          if (table !== 'inference_results') return chain({ data: [], error: null });
          const calls = { eq: [] as unknown[][], in: [] as unknown[][] };
          reads.push(calls);
          const query = chain(reads.length === 1 ? { data: backlog, error: null } : roomRead);
          query.eq = (...args: unknown[]) => {
            calls.eq.push(args);
            if (args[0] === 'status' && args[1] === 'pending') query.then = chain(pendingRead).then;
            return query;
          };
          query.in = (...args: unknown[]) => (calls.in.push(args), query);
          return query;
        }),
      };
      return { sb, reads };
    }

    const pendingByResult = (page: { reviews: PendingInferenceReview[] }) =>
      Object.fromEntries(
        page.reviews.map((review) => [review.resultId, review.sameProductPending]),
      );

    it('includes an in-flight reading through the shortcut and fails closed if that read fails', async () => {
      const pending = { ...productRow('in-flight', 'c1', MINT), status: 'pending' };
      for (const result of [
        { data: [pending], error: null },
        { data: null, error: { message: 'permission denied' } },
      ]) {
        const { sb, reads } = queueSb([productRow('mint-1', 'c1', MINT)], undefined, result);
        const page = await getPendingInferenceReviewPageForOrg(sb as never, 'o1', 1);
        expect(pendingByResult(page)).toEqual({ 'mint-1': result.error ? null : true });
        expect(reads).toHaveLength(2);
      }
    });

    it('answers from the whole backlog when it read every waiting reading', async () => {
      // Any other new-product reading counts, whatever it is named.
      const { sb, reads } = queueSb([
        productRow('mint-1', 'c1', MINT),
        productRow('rice-22', 'c1', RICE),
      ]);

      const page = await getPendingInferenceReviewPageForOrg(sb as never, 'o1', 1);

      expect(pendingByResult(page)).toEqual({ 'mint-1': true, 'rice-22': true });
      // Only one extra bounded query for readings whose gate has not finished.
      expect(reads).toHaveLength(2);
    });

    it('reads the rooms on their own for one camera’s queue, so other cameras count', async () => {
      // Camera c2 watches the same room and saw the same product go on the shelf.
      const { sb, reads } = queueSb([productRow('mint-1', 'c1', MINT)], {
        data: [productRow('mint-1', 'c1', MINT), productRow('mint-22', 'c2', MINT)],
        error: null,
      });

      const page = await getPendingInferenceReviewPageForOrg(sb as never, 'o1', 1, 'c1');

      expect(pendingByResult(page)).toEqual({ 'mint-1': true });
      expect(reads).toHaveLength(3);
      expect(reads[1]!.eq).toEqual(
        expect.arrayContaining([
          ['organization_id', 'o1'],
          ['status', 'needs_review'],
        ]),
      );
      expect(reads[1]!.eq).not.toContainEqual(['camera_id', 'c1']);
      expect(reads[1]!.in).toEqual([['source_room_id', ['room-1']]]);
    });

    it('keeps the one tap in one camera’s queue when nothing else waits in the room', async () => {
      // The other reading is of an item already on the room's list.
      const { sb } = queueSb([productRow('mint-1', 'c1', MINT)], {
        data: [
          productRow('mint-1', 'c1', MINT),
          {
            ...productRow('rice-333', 'c2', RICE, 'room-1', true),
            captured_at: '2026-08-07T00:05:00Z',
          },
        ],
        error: null,
      });

      const page = await getPendingInferenceReviewPageForOrg(sb as never, 'o1', 1, 'c1');

      expect(pendingByResult(page)).toEqual({ 'mint-1': false });
    });

    it('does not know, and says so, when the rooms’ read fails or fills its cap', async () => {
      const failed = queueSb([productRow('mint-1', 'c1', MINT)], {
        data: null,
        error: { message: 'permission denied' },
      });
      const page = await getPendingInferenceReviewPageForOrg(failed.sb as never, 'o1', 1, 'c1');
      // The queue itself is untouched: only the one tap is held back.
      expect(page.total).toBe(1);
      expect(pendingByResult(page)).toEqual({ 'mint-1': null });
      expect(logger.error).not.toHaveBeenCalled();

      const capped = queueSb([productRow('mint-1', 'c1', MINT)], {
        data: Array.from({ length: 1000 }, (_, index) => productRow(`r-${index}`, 'c1', RICE)),
        error: null,
      });
      const full = await getPendingInferenceReviewPageForOrg(capped.sb as never, 'o1', 1, 'c1');
      expect(pendingByResult(full)).toEqual({ 'mint-1': null });
    });

    it('reads the rooms on their own once the backlog read is cut off at its cap', async () => {
      const backlog = [
        productRow('mint-1', 'c1', MINT),
        ...Array.from({ length: 999 }, (_, index) =>
          productRow(`r-${index}`, 'c1', RICE, 'room-2'),
        ),
      ];
      const { sb, reads } = queueSb(backlog, {
        data: [productRow('mint-1', 'c1', MINT), productRow('mint-old', 'c1', MINT)],
        error: null,
      });

      const page = await getPendingInferenceReviewPageForOrg(sb as never, 'o1', 1);

      expect(page.mayHaveMore).toBe(true);
      expect(page.reviews.find((review) => review.resultId === 'mint-1')?.sameProductPending).toBe(
        true,
      );
      expect(reads).toHaveLength(3);
    });
  });

  it('does not count legacy routine checks as review decisions', async () => {
    const sb = makeSb({
      mainResult: {
        data: [
          {
            id: 'routine-1',
            camera_id: 'c1',
            source_room_id: 'room-1',
            captured_at: '2026-08-07T00:00:00Z',
            thumbnail_url: null,
            thumbnail_path: 'org/o1/c1/routine-1.jpg',
            pending_deltas: [{ quantity: 0, confidence: 0, inventory_delta_direction: 'none' }],
            summary: {
              event_type: 'ambiguous_activity',
              display_text: 'shelf touched, count unchanged',
            },
          },
        ],
        error: null,
      },
    });

    const page = await getPendingInferenceReviewPageForOrg(sb as never, 'o1', 1);

    expect(page.total).toBe(0);
    expect(page.reviews).toEqual([]);
  });

  it('degrades to an empty page instead of throwing when the column is missing (PM-389)', async () => {
    // The exact production failure: code shipped ahead of its migration, so
    // PostgREST rejected the select. This must cost the review panel, not the
    // entire /inventory page.
    const sb = makeSb({
      mainResult: {
        data: null,
        error: { message: 'column inference_results.source_room_id does not exist' },
      },
    });

    const page = await getPendingInferenceReviewPageForOrg(sb as never, 'o1', 1);

    expect(page).toEqual({
      reviews: [],
      page: 1,
      pageSize: PENDING_INFERENCE_PAGE_SIZE,
      total: 0,
      photoTotal: 0,
      cameras: [],
      mayHaveMore: false,
      readFailed: true,
    });
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it('degrades to an empty page when the query throws outright', async () => {
    const sb = makeSb({ throwOnMain: true });

    const page = await getPendingInferenceReviewPageForOrg(sb as never, 'o1', 1);

    expect(page.reviews).toEqual([]);
    expect(page.total).toBe(0);
    expect(page).toHaveProperty('readFailed', true);
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it('keeps the requested page number when degrading', async () => {
    // The tab's "back to review" href is built from `page`; resetting it to 1
    // would silently bounce the user to the first page on any hiccup.
    const sb = makeSb({
      mainResult: { data: null, error: { message: 'boom' } },
    });

    const page = await getPendingInferenceReviewPageForOrg(sb as never, 'o1', 3);

    expect(page.page).toBe(3);
  });

  it('normalizes a nonsense page number when degrading', async () => {
    const sb = makeSb({
      mainResult: { data: null, error: { message: 'boom' } },
    });

    const page = await getPendingInferenceReviewPageForOrg(sb as never, 'o1', -7);

    expect(page.page).toBe(1);
  });
});

describe('listLiveInventoryRows', () => {
  /** Records every filter and answers each keyset page from `pages`, in order. */
  function pagedSb(pages: { id: string }[][]) {
    const calls: { method: string; args: unknown[] }[] = [];
    let served = 0;
    const from = vi.fn(() => {
      const query: Record<string, unknown> = {};
      for (const method of ['select', 'eq', 'in', 'is', 'order', 'limit', 'gt']) {
        query[method] = (...args: unknown[]) => {
          calls.push({ method, args });
          return query;
        };
      }
      query.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
        Promise.resolve({ data: pages[served++] ?? [], error: null }).then(res, rej);
      return query;
    });
    return { sb: { from }, calls, from };
  }

  const rowsFrom = (start: number, count: number) =>
    Array.from({ length: count }, (_, index) => ({
      id: `item-${String(start + index).padStart(4, '0')}`,
      display_name: `Item ${start + index}`,
      category: null,
      room_id: 'room-1',
    }));

  it('reads every live row in the asked rooms, past the 1000-row response cap', async () => {
    const first = rowsFrom(0, KEYSET_PAGE_SIZE);
    const { sb, calls } = pagedSb([
      first,
      rowsFrom(KEYSET_PAGE_SIZE, KEYSET_PAGE_SIZE),
      rowsFrom(1000, 2),
    ]);

    const rows = await listLiveInventoryRows(sb as never, 'o1', {
      roomIds: ['room-1', 'room-2', 'room-1'],
    });

    expect(rows).toHaveLength(1002);
    expect(calls).toContainEqual({ method: 'eq', args: ['organization_id', 'o1'] });
    expect(calls).toContainEqual({ method: 'in', args: ['room_id', ['room-1', 'room-2']] });
    expect(calls).toContainEqual({ method: 'is', args: ['removed_at', null] });
    expect(calls).toContainEqual({ method: 'gt', args: ['id', first.at(-1)!.id] });
  });

  it('reads what a camera card needs to judge units and timing', async () => {
    const { sb, calls } = pagedSb([rowsFrom(0, 1)]);

    await listLiveInventoryRows(sb as never, 'o1', { roomIds: ['room-1'] });

    // The room unit and the shared product's unit (the unit a count is in, as
    // the gate reads it), the count, and when the row was created.
    expect(calls).toContainEqual({
      method: 'select',
      args: [
        'id, display_name, category, room_id, unit, quantity_on_hand, created_at, canonical:canonical_items!inventory_items_canonical_item_id_fkey(unit_of_measure)',
      ],
    });
  });

  it('reads named rows by id', async () => {
    const { sb, calls } = pagedSb([rowsFrom(0, 1)]);

    await listLiveInventoryRows(sb as never, 'o1', { ids: ['item-0000'] });

    expect(calls).toContainEqual({ method: 'in', args: ['id', ['item-0000']] });
  });

  it('asks nothing for an empty scope, which would otherwise drop the filter', async () => {
    const { sb, from } = pagedSb([]);

    expect(await listLiveInventoryRows(sb as never, 'o1', { roomIds: [] })).toEqual([]);
    expect(await listLiveInventoryRows(sb as never, 'o1', { ids: [] })).toEqual([]);
    expect(from).not.toHaveBeenCalled();
  });
});

describe('reviewCardItemOf', () => {
  const live = {
    id: 'item-1',
    display_name: 'Soap',
    category: null,
    room_id: 'room-1',
    unit: null,
    quantity_on_hand: 50,
    created_at: '2026-10-01T00:00:00.000Z',
    canonical: { unit_of_measure: 'each' },
  };

  it('names a live row as a review card does, with the unit its count is in', () => {
    expect(reviewCardItemOf(live)).toEqual({
      id: 'item-1',
      name: 'Soap',
      unit: 'each',
      createdAt: '2026-10-01T00:00:00.000Z',
      quantityOnHand: 50,
    });
  });

  it('prefers the room unit, reads a list-shaped embed and names an unnamed row', () => {
    expect(
      reviewCardItemOf({
        ...live,
        display_name: null,
        unit: ' bottle ',
        canonical: [{ unit_of_measure: 'each' }],
      }),
    ).toMatchObject({ name: '—', unit: 'bottle' });
    expect(reviewCardItemOf({ ...live, canonical: [] }).unit).toBeNull();
  });
});

describe('listInventoryCategories', () => {
  it('names each category in use once, whatever its casing, in order', async () => {
    const rows = [
      { id: 'a', category: 'Supplies' },
      { id: 'b', category: ' supplies ' },
      { id: 'c', category: 'Food' },
      { id: 'd', category: '  ' },
    ];
    const query: Record<string, unknown> = {};
    for (const method of ['select', 'eq', 'is', 'not', 'order', 'limit', 'gt']) {
      query[method] = () => query;
    }
    query.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
      Promise.resolve({ data: rows, error: null }).then(res, rej);

    const categories = await listInventoryCategories({ from: () => query } as never, 'o1');

    expect(categories).toEqual(['Food', 'Supplies']);
  });
});

describe('pending reading safety queries', () => {
  const row = {
    id: 'pending-1',
    source_room_id: 'room-1',
    status: 'pending',
    captured_at: '2026-10-19T10:00:00Z',
    created_at: '2026-10-19T10:00:02Z',
    summary: { contract: 'text-v1', event_type: 'unresolved_activity' },
    pending_deltas: [],
  };
  function pendingClient(
    pending: unknown = { data: [row], error: null },
    waiting: unknown = { data: [], error: null },
  ) {
    const queries: Record<string, unknown[]>[] = [];
    return {
      queries,
      sb: {
        from: vi.fn(() => {
          const calls: Record<string, unknown[]> = {};
          queries.push(calls);
          let result = waiting;
          const q = chain(waiting);
          q.select = (...args: unknown[]) => {
            calls.select = args;
            return q;
          };
          q.eq = (...args: unknown[]) => {
            (calls.eq ??= []).push(args);
            if (args[0] === 'status' && args[1] === 'pending') result = pending;
            return q;
          };
          q.gte = (...args: unknown[]) => {
            calls.gte = args;
            return q;
          };
          q.or = (...args: unknown[]) => {
            calls.or = args;
            return q;
          };
          q.in = (...args: unknown[]) => {
            calls.in = args;
            return q;
          };
          q.limit = (...args: unknown[]) => {
            calls.limit = args;
            return chain(result);
          };
          return q;
        }),
      },
    };
  }
  it('bounds pending reads to one hour and the same tenant, source and rooms', async () => {
    const { sb, queries } = pendingClient();
    const before = Date.now();
    expect(await readPendingInRooms(sb as never, 'o1', ['room-1'])).toEqual([row]);
    const q = queries[0]!;
    expect(q.eq).toEqual([
      ['organization_id', 'o1'],
      ['status', 'pending'],
    ]);
    expect(q.in).toEqual(['source_room_id', ['room-1']]);
    expect(q.limit).toEqual([1000]);
    expect(q.select?.[0]).toContain('status, captured_at, created_at');
    expect(q.or?.[0]).toContain('contract');
    expect(q.gte?.[0]).toBe('created_at');
    expect(Date.parse(String(q.gte?.[1]))).toBeGreaterThanOrEqual(before - 3_600_000);
    expect(Date.parse(String(q.gte?.[1]))).toBeLessThanOrEqual(Date.now() - 3_600_000);
    expect(await readPendingInRooms(sb as never, 'o1', [])).toEqual([]);
    expect(queries).toHaveLength(1);
  });
  it('merges pending and waiting results and fails closed if either is unread or capped', async () => {
    const waitingRow = { ...row, id: 'waiting', status: 'needs_review' };
    const good = pendingClient(undefined, { data: [waitingRow], error: null });
    expect(await readUndecidedInRooms(good.sb as never, 'o1', ['room-1'])).toEqual([
      waitingRow,
      row,
    ]);
    for (const bad of [
      { data: null, error: { message: 'permission denied' } },
      { data: Array.from({ length: 1000 }, () => row), error: null },
    ]) {
      for (const side of ['pending', 'waiting']) {
        const c = side === 'pending' ? pendingClient(bad) : pendingClient(undefined, bad);
        expect(await readUndecidedInRooms(c.sb as never, 'o1', ['room-1'])).toBeNull();
      }
    }
  });
});
