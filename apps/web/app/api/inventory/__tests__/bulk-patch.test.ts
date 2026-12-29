import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

const rpcMock = vi.fn();
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve({ rpc: rpcMock }),
}));
vi.mock('@/lib/auth/session', () => ({
  getSession: () =>
    Promise.resolve({ userId: 'u-1', organizationId: 'o-1', vertical: 'other', role: 'owner' }),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/audit/log', () => ({ audit: () => Promise.resolve() }));
const scheduleLowStockRefresh = vi.fn();
vi.mock('@/lib/notifications/low-stock-alert', () => ({
  scheduleLowStockRefresh: (orgId: string) => scheduleLowStockRefresh(orgId),
}));

import { PATCH } from '../bulk/route';

const ID = '123e4567-e89b-12d3-a456-426614174000';

beforeEach(() => {
  scheduleLowStockRefresh.mockReset();
  rpcMock.mockReset();
  rpcMock.mockResolvedValue({ data: { ok: true, results: [] }, error: null });
});

function patch(body: unknown) {
  return PATCH(
    new Request('http://test/api/inventory/bulk', {
      method: 'PATCH',
      body: JSON.stringify(body),
    }) as unknown as NextRequest,
  );
}

describe('PATCH /api/inventory/bulk (batch RPC rewire)', () => {
  it('delete routes through bulk_soft_remove_inventory_items', async () => {
    const res = await patch({ action: 'delete', ids: [ID] });
    expect(res.status).toBe(200);
    expect(rpcMock).toHaveBeenCalledWith(
      'bulk_soft_remove_inventory_items',
      expect.objectContaining({ p_items: [{ id: ID, reason: 'bulk_delete' }] }),
    );
    // A removal writes no count, so the low-stock alert is refreshed directly.
    expect(scheduleLowStockRefresh).toHaveBeenCalledWith('o-1');
  });

  it('set_category routes through bulk_update_inventory_metadata with the patch', async () => {
    const res = await patch({ action: 'set_category', ids: [ID], category: 'consumable' });
    expect(res.status).toBe(200);
    const [fn, args] = rpcMock.mock.calls[0] as [string, { p_items: Record<string, unknown>[] }];
    expect(fn).toBe('bulk_update_inventory_metadata');
    expect(args.p_items[0]).toMatchObject({ id: ID, category: 'consumable' });
  });

  it('set_reorder_points maps each pair into the batch', async () => {
    const res = await patch({
      action: 'set_reorder_points',
      pairs: [{ id: ID, reorder_point: 7 }],
    });
    expect(res.status).toBe(200);
    const [fn, args] = rpcMock.mock.calls[0] as [string, { p_items: Record<string, unknown>[] }];
    expect(fn).toBe('bulk_update_inventory_metadata');
    expect(args.p_items[0]).toMatchObject({ id: ID, reorder_point: 7 });
  });

  // set_reorder_point now runs through lib/inventory/bulk-targets, which Argus's
  // set-item-targets action shares. These two pin the route's half of that seam.
  it('set_reorder_point still writes one target across the ids and answers with the count', async () => {
    const res = await patch({ action: 'set_reorder_point', ids: [ID], reorder_point: 12 });
    expect(res.status).toBe(200);
    const [fn, args] = rpcMock.mock.calls[0] as [string, { p_items: Record<string, unknown>[] }];
    expect(fn).toBe('bulk_update_inventory_metadata');
    expect(args.p_items[0]).toMatchObject({ id: ID, reorder_point: 12 });
    const json = (await res.json()) as { data: { updated: number } };
    expect(json.data).toEqual({ updated: 1 });
  });

  it('a rolled-back set_reorder_point still surfaces as 400 carrying the RPC envelope', async () => {
    rpcMock.mockResolvedValue({
      data: { ok: false, rolledBack: true, attempted: 1, errors: [{ index: 0, error: 'nope' }] },
      error: null,
    });
    const res = await patch({ action: 'set_reorder_point', ids: [ID], reorder_point: 12 });
    expect(res.status).toBe(400);
    const json = (await res.json()) as { data: { rolledBack: boolean } };
    expect(json.data.rolledBack).toBe(true);
  });

  it('a rolled-back batch surfaces as 400', async () => {
    rpcMock.mockResolvedValue({
      data: { ok: false, rolledBack: true, errors: [] },
      error: null,
    });
    const res = await patch({ action: 'delete', ids: [ID] });
    expect(res.status).toBe(400);
    expect(scheduleLowStockRefresh).not.toHaveBeenCalled();
  });
});
