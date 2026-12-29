import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readReviewHolds } from '../holds-load';
import { logger } from '@/lib/logger';

vi.mock('@/lib/logger', () => ({ logger: { warn: vi.fn() } }));

function client(rpc = vi.fn().mockResolvedValue({ data: [], error: null })) {
  return { sb: { rpc } as unknown as Parameters<typeof readReviewHolds>[0], rpc };
}

beforeEach(() => vi.clearAllMocks());

describe('readReviewHolds', () => {
  it('groups the database holds by reading and resolves known blocking pages', async () => {
    const { sb, rpc } = client(
      vi.fn().mockResolvedValue({
        data: [
          {
            result_id: 'r1',
            inventory_item_id: 'i1',
            hold: 'superseded',
            blocking_result_id: null,
          },
          {
            result_id: 'r1',
            inventory_item_id: 'i2',
            hold: 'earlier_waiting',
            blocking_result_id: 'old',
          },
          {
            result_id: 'r2',
            inventory_item_id: 'i3',
            hold: 'earlier_waiting',
            blocking_result_id: 'outside',
          },
          { result_id: 'r2', inventory_item_id: 'i4', hold: 'unknown', blocking_result_id: null },
        ],
        error: null,
      }),
    );
    const holds = await readReviewHolds(sb, 'org', ['r1', 'r2'], (id) => (id === 'old' ? 2 : null));
    expect(rpc).toHaveBeenCalledExactlyOnceWith('camera_review_holds', {
      p_result_ids: ['r1', 'r2'],
    });
    expect([...holds]).toEqual([
      [
        'r1',
        [
          { inventoryItemId: 'i1', kind: 'superseded', blockingResultId: null, blockingPage: null },
          {
            inventoryItemId: 'i2',
            kind: 'earlier_waiting',
            blockingResultId: 'old',
            blockingPage: 2,
          },
        ],
      ],
      [
        'r2',
        [
          {
            inventoryItemId: 'i3',
            kind: 'earlier_waiting',
            blockingResultId: 'outside',
            blockingPage: null,
          },
        ],
      ],
    ]);
  });

  it('does not invent a page for a single-reading load', async () => {
    const { sb } = client(
      vi.fn().mockResolvedValue({
        data: [
          {
            result_id: 'r1',
            inventory_item_id: 'i1',
            hold: 'earlier_waiting',
            blocking_result_id: 'old',
          },
        ],
        error: null,
      }),
    );
    expect((await readReviewHolds(sb, 'org', ['r1'])).get('r1')?.[0]?.blockingPage).toBeNull();
  });

  it('does not call the database for an empty list or a client without RPC', async () => {
    const { sb, rpc } = client();
    expect(await readReviewHolds(sb, 'org', [])).toEqual(new Map());
    expect(await readReviewHolds({}, 'org', ['r1'])).toEqual(new Map());
    expect(rpc).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('accepts 50 ids but refuses more without making an RPC', async () => {
    const { sb, rpc } = client();
    const ids = Array.from({ length: 50 }, (_, index) => `r${index}`);
    await readReviewHolds(sb, 'org', ids);
    expect(rpc).toHaveBeenCalledOnce();
    rpc.mockClear();
    expect(await readReviewHolds(sb, 'org', [...ids, 'overflow'])).toEqual(new Map());
    expect(rpc).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        subsystem: 'web:inventory',
        orgId: 'org',
        readings: 51,
      }),
    );
  });

  it('rebuilds the RPC after a transient schema-cache error', async () => {
    const { sb, rpc } = client(
      vi
        .fn()
        .mockResolvedValueOnce({
          data: null,
          error: { code: 'PGRST202', message: 'function missing from schema cache' },
        })
        .mockResolvedValueOnce({ data: [], error: null }),
    );
    expect(await readReviewHolds(sb, 'org', ['r1'])).toEqual(new Map());
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it.each(['returned', 'thrown'])(
    'returns no holds and warns on a %s RPC failure',
    async (failure) => {
      const rpc = vi.fn();
      if (failure === 'returned')
        rpc.mockResolvedValue({ data: null, error: { message: 'permission denied' } });
      else rpc.mockRejectedValue(new Error('request unavailable'));
      expect(await readReviewHolds(client(rpc).sb, 'org', ['r1'])).toEqual(new Map());
      expect(rpc).toHaveBeenCalledOnce();
      expect(logger.warn).toHaveBeenCalledWith(
        'camera review holds unread; cards show no hold before the tap',
        expect.objectContaining({ subsystem: 'web:inventory', orgId: 'org', readings: 1 }),
      );
    },
  );
});
