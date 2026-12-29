import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ hasCapability: vi.fn() }));
vi.mock('@/lib/auth/capabilities', () => ({ hasCapability: mocks.hasCapability }));

import { fromRpcError } from '@/lib/api/respond';
import { ScanCommitError } from '@/lib/inventory/scan-commit-command';
import {
  COUNT_FORBIDDEN_MESSAGE,
  CountFromReviewError,
  countFromReview,
  countFromReviewBodySchema,
  countRequestId,
} from '../count-from-review';
import { ReviewDecisionError } from '../decide';

const RESULT = '11111111-1111-4111-8111-111111111111';
const ROOM = '22222222-2222-4222-8222-222222222222';
const ITEM = '33333333-3333-4333-8333-333333333333';
const OTHER_ROOM = '44444444-4444-4444-8444-444444444444';
const REQUEST_ID = `camera-review:${RESULT}:${ITEM}:6`;

const WAITING = { id: RESULT, status: 'needs_review', source_room_id: ROOM };
const LIVE_ITEM = { id: ITEM, room_id: ROOM, removed_at: null };

type Row = Record<string, unknown> | null;
interface RpcAnswer {
  data?: unknown;
  error: { message: string } | null;
}

/**
 * A session client: each table answers `select … eq … maybeSingle()` from a
 * queue (or a fixed row); every rpc is recorded and answered by name.
 */
function client(
  tables: Record<string, Row | Row[]>,
  rpcs: Partial<Record<'commit_scan_count' | 'reject_inference_result', RpcAnswer>> = {},
) {
  const queues = new Map(
    Object.entries(tables).map(([table, rows]) => [table, Array.isArray(rows) ? [...rows] : rows]),
  );
  const filters: [string, string, unknown][] = [];
  const from = vi.fn((table: string) => {
    const node = {
      select: () => node,
      eq: (column: string, value: unknown) => {
        filters.push([table, column, value]);
        return node;
      },
      maybeSingle: () => {
        const queued = queues.get(table);
        const data = Array.isArray(queued) ? (queued.shift() ?? null) : (queued ?? null);
        return Promise.resolve({ data, error: null });
      },
    };
    return node;
  });
  const rpc = vi.fn((name: 'commit_scan_count' | 'reject_inference_result') =>
    Promise.resolve(
      rpcs[name] ??
        (name === 'commit_scan_count'
          ? { data: { room_id: ROOM, line_count: 1, applied: [], replayed: false }, error: null }
          : { data: null, error: null }),
    ),
  );
  return { sb: { from, rpc } as never, from, rpc, filters };
}

const INPUT = {
  organizationId: 'org-1',
  userId: 'user-1',
  resultId: RESULT,
  inventoryItemId: ITEM,
  countedQuantity: 6,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.hasCapability.mockResolvedValue(true);
});

describe('countFromReviewBodySchema', () => {
  it('takes an item and a whole, non-negative count, and nothing else', () => {
    expect(
      countFromReviewBodySchema.parse({ inventory_item_id: ITEM, counted_quantity: 0 }),
    ).toEqual({ inventory_item_id: ITEM, counted_quantity: 0 });
    for (const body of [
      { inventory_item_id: ITEM, counted_quantity: -1 },
      { inventory_item_id: ITEM, counted_quantity: 2.5 },
      { inventory_item_id: ITEM, counted_quantity: 2_147_483_648 },
      { inventory_item_id: 'not-a-uuid', counted_quantity: 1 },
      { inventory_item_id: ITEM, counted_quantity: 1, room_id: ROOM },
    ]) {
      expect(countFromReviewBodySchema.safeParse(body).success).toBe(false);
    }
  });
});

describe('countFromReview', () => {
  it('counts through the scan seam with the reading’s request id, then closes the reading', async () => {
    const c = client({ inference_results: WAITING, inventory_items: LIVE_ITEM });

    await expect(countFromReview(c.sb, INPUT)).resolves.toEqual({
      status: 'counted',
      quantityOnHand: 6,
      replayed: false,
    });

    expect(c.rpc.mock.calls).toEqual([
      [
        'commit_scan_count',
        {
          p_room: ROOM,
          p_request_id: REQUEST_ID,
          p_lines: [{ inventory_item_id: ITEM, counted_quantity: 6 }],
        },
      ],
      ['reject_inference_result', { p_result: RESULT }],
    ]);
    expect(c.filters).toContainEqual(['inference_results', 'organization_id', 'org-1']);
    expect(c.filters).toContainEqual(['inventory_items', 'organization_id', 'org-1']);
  });

  it('names the reading, the item and the number in one stable request id, in lower case', () => {
    // Hex letters, so lower-casing is actually exercised.
    const result = 'abcdef12-3456-4abc-8def-abcdef123456';
    const item = 'fedcba98-7654-4fed-8cba-fedcba987654';
    const id = `camera-review:${result}:${item}:6`;
    expect(countRequestId(INPUT)).toBe(REQUEST_ID);
    expect(countRequestId({ ...INPUT, resultId: result, inventoryItemId: item })).toBe(id);
    expect(
      countRequestId({
        ...INPUT,
        resultId: result.toUpperCase(),
        inventoryItemId: item.toUpperCase(),
      }),
    ).toBe(id);
  });

  it('answers this person’s replay after their count closed the reading, with the count now', async () => {
    for (const onHand of [6, 2]) {
      // 2: the count was changed again after the first copy saved 6.
      const c = client({
        inference_results: { ...WAITING, status: 'rejected' },
        scan_commits: { committed_by: 'user-1' },
        inventory_items: { quantity_on_hand: onHand },
      });

      await expect(countFromReview(c.sb, INPUT)).resolves.toEqual({
        status: 'counted',
        quantityOnHand: onHand,
        replayed: true,
      });
      expect(c.rpc).not.toHaveBeenCalled();
      expect(c.filters).toContainEqual(['scan_commits', 'request_id', REQUEST_ID]);
      expect(c.filters).toContainEqual(['scan_commits', 'organization_id', 'org-1']);
    }
  });

  it('refuses a reading someone else decided, even with the same number counted, writing nothing', async () => {
    for (const commit of [null, { committed_by: 'user-2' }]) {
      const c = client({
        inference_results: { ...WAITING, status: 'rejected' },
        scan_commits: commit,
      });

      await expect(countFromReview(c.sb, INPUT)).rejects.toMatchObject({
        status: 409,
        code: 'already_reviewed',
      });
      expect(c.rpc).not.toHaveBeenCalled();
    }
  });

  it('carries this person’s replay the seam answered while the reading was still open', async () => {
    // The count landed, then the response was lost before the reading closed.
    const c = client(
      {
        inference_results: WAITING,
        inventory_items: [LIVE_ITEM, { quantity_on_hand: 5 }],
        scan_commits: { committed_by: 'user-1' },
      },
      { commit_scan_count: { data: { room_id: ROOM, replayed: true }, error: null } },
    );
    await expect(countFromReview(c.sb, INPUT)).resolves.toEqual({
      status: 'counted',
      quantityOnHand: 5,
      replayed: true,
    });
    expect(c.rpc).toHaveBeenCalledWith('reject_inference_result', { p_result: RESULT });
  });

  it('never claims someone else’s count of the same number as this one', async () => {
    const c = client(
      {
        inference_results: WAITING,
        inventory_items: LIVE_ITEM,
        scan_commits: { committed_by: 'user-2' },
      },
      { commit_scan_count: { data: { room_id: ROOM, replayed: true }, error: null } },
    );
    await expect(countFromReview(c.sb, INPUT)).rejects.toMatchObject({
      status: 409,
      code: 'counted_by_someone_else',
    });
    expect(c.rpc).not.toHaveBeenCalledWith('reject_inference_result', expect.anything());
  });

  it('reads a second copy of the same request racing the first as that request', async () => {
    const c = client(
      {
        inference_results: WAITING,
        inventory_items: LIVE_ITEM,
        scan_commits: { committed_by: 'user-1' },
      },
      {
        commit_scan_count: {
          error: {
            message:
              'duplicate key value violates unique constraint "scan_commits_org_request_key"',
          },
        },
        reject_inference_result: { error: { message: 'conflict: result not awaiting review' } },
      },
    );
    await expect(countFromReview(c.sb, INPUT)).resolves.toEqual({
      status: 'counted',
      quantityOnHand: 6,
      replayed: true,
    });
  });

  it.each([
    ['in another room', { ...LIVE_ITEM, room_id: OTHER_ROOM }],
    ['removed', { ...LIVE_ITEM, removed_at: '2026-10-20T10:00:00.000Z' }],
    ['unreadable', null],
  ])('refuses an item %s before writing', async (_name, item) => {
    const c = client({ inference_results: WAITING, inventory_items: item });

    await expect(countFromReview(c.sb, INPUT)).rejects.toMatchObject({
      status: 409,
      code: 'item_not_in_room',
      message: 'That item is not in this reading’s room.',
    });
    expect(c.rpc).not.toHaveBeenCalled();
  });

  it('refuses a reading it cannot read as not found', async () => {
    const c = client({ inference_results: null });
    await expect(countFromReview(c.sb, INPUT)).rejects.toMatchObject({
      status: 404,
      code: 'not_found',
    });
  });

  it('refuses a reading whose room is gone', async () => {
    const c = client({ inference_results: { ...WAITING, source_room_id: null } });
    await expect(countFromReview(c.sb, INPUT)).rejects.toMatchObject({
      status: 409,
      code: 'room_unavailable',
    });
    expect(c.rpc).not.toHaveBeenCalled();
  });

  it.each([
    ['inventory.adjust', 'vision.accept'],
    ['vision.accept', 'inventory.adjust'],
  ])(
    'refuses a person without %s with a plain answer, reading and writing nothing',
    async (missing) => {
      mocks.hasCapability.mockImplementation((_sb: unknown, _user: string, capability: string) =>
        Promise.resolve(capability !== missing),
      );
      const c = client({ inference_results: WAITING, inventory_items: LIVE_ITEM });

      const error = await countFromReview(c.sb, INPUT).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(CountFromReviewError);
      expect(error).toMatchObject({
        status: 403,
        code: 'forbidden',
        message: COUNT_FORBIDDEN_MESSAGE,
      });
      expect(c.from).not.toHaveBeenCalled();
      expect(c.rpc).not.toHaveBeenCalled();
    },
  );

  it('keeps the count when someone closed the reading between the read and the count', async () => {
    const c = client(
      { inference_results: WAITING, inventory_items: LIVE_ITEM },
      { reject_inference_result: { error: { message: 'conflict: result not awaiting review' } } },
    );
    await expect(countFromReview(c.sb, INPUT)).resolves.toEqual({
      status: 'counted',
      quantityOnHand: 6,
      replayed: false,
    });
  });

  it('passes any other reject refusal through the review’s plain-language table', async () => {
    const c = client(
      { inference_results: WAITING, inventory_items: LIVE_ITEM },
      { reject_inference_result: { error: { message: 'forbidden: capability' } } },
    );
    const error = await countFromReview(c.sb, INPUT).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ReviewDecisionError);
    expect(error).toMatchObject({ kind: 'rpc', message: 'forbidden: capability' });
  });

  it('hands the count seam’s own refusal to the shared prefix table', async () => {
    const c = client(
      { inference_results: WAITING, inventory_items: LIVE_ITEM, scan_commits: null },
      { commit_scan_count: { error: { message: 'not found: inventory item' } } },
    );
    const error = await countFromReview(c.sb, INPUT).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ScanCommitError);
    const response = fromRpcError(error as ScanCommitError);
    expect(response.status).toBe(404);
    expect(c.rpc).not.toHaveBeenCalledWith('reject_inference_result', expect.anything());
  });
});
