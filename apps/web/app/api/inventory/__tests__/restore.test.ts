import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

const rpcMock = vi.fn();
const getSession = vi.fn();
const checkRateLimit = vi.fn();
const requireUnlockedWorkspace = vi.fn();
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve({ rpc: rpcMock, from: vi.fn() }),
}));
vi.mock('@/lib/auth/session', () => ({
  getSession: () => getSession(),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: (...args: unknown[]) => checkRateLimit(...args),
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/billing/guard', () => ({
  requireUnlockedWorkspace: () => requireUnlockedWorkspace(),
}));
const scheduleLowStockRefresh = vi.fn();
vi.mock('@/lib/notifications/low-stock-alert', () => ({
  scheduleLowStockRefresh: (orgId: string) => scheduleLowStockRefresh(orgId),
}));

import { POST } from '../[id]/restore/route';

beforeEach(() => {
  vi.clearAllMocks();
  getSession.mockResolvedValue({ userId: 'u-1', organizationId: 'o-1' });
  checkRateLimit.mockResolvedValue(null);
  requireUnlockedWorkspace.mockResolvedValue(null);
});

describe('POST /api/inventory/[id]/restore', () => {
  it('returns 401 before billing, rate, or RPC work', async () => {
    getSession.mockResolvedValue(null);
    const res = await POST({} as unknown as NextRequest, {
      params: Promise.resolve({ id: '11111111-1111-4111-8111-111111111111' }),
    });
    expect(res.status).toBe(401);
    expect(requireUnlockedWorkspace).not.toHaveBeenCalled();
    expect(checkRateLimit).not.toHaveBeenCalled();
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('calls restore_inventory_item and returns the id', async () => {
    rpcMock.mockResolvedValueOnce({ data: null, error: null });
    const res = await POST({} as unknown as NextRequest, {
      params: Promise.resolve({ id: '11111111-1111-4111-8111-111111111111' }),
    });
    expect(rpcMock).toHaveBeenCalledWith('restore_inventory_item', {
      p_item: '11111111-1111-4111-8111-111111111111',
    });
    expect(res.status).toBe(200);
    // A restore writes no count, so the low-stock alert is refreshed directly.
    expect(scheduleLowStockRefresh).toHaveBeenCalledWith('o-1');
  });

  it('rejects a non-uuid id with 404 without touching the DB', async () => {
    const res = await POST({} as unknown as NextRequest, {
      params: Promise.resolve({ id: 'not-a-uuid' }),
    });
    expect(res.status).toBe(404);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('answers a stale undo (item not removed) with 409, not a 500 incident', async () => {
    rpcMock.mockResolvedValueOnce({
      data: null,
      error: { message: 'forbidden: item not found in org or not removed' },
    });
    const res = await POST({} as unknown as NextRequest, {
      params: Promise.resolve({ id: '11111111-1111-4111-8111-111111111111' }),
    });
    expect(res.status).toBe(409);
    expect(scheduleLowStockRefresh).not.toHaveBeenCalled();
  });

  it('maps an unexpected RPC error through fromError', async () => {
    rpcMock.mockResolvedValueOnce({ data: null, error: { message: 'connection reset' } });
    const res = await POST({} as unknown as NextRequest, {
      params: Promise.resolve({ id: '11111111-1111-4111-8111-111111111111' }),
    });
    expect(res.status).toBe(500);
  });

  it.each([
    ['not found: inventory item', 404, 'not_found'],
    ['invalid: restore is unavailable', 422, 'invalid'],
  ])('maps supported non-stale RPC error %s', async (message, status, code) => {
    rpcMock.mockResolvedValueOnce({ data: null, error: { message } });
    const res = await POST({} as unknown as NextRequest, {
      params: Promise.resolve({ id: '11111111-1111-4111-8111-111111111111' }),
    });
    expect(res.status).toBe(status);
    await expect(res.json()).resolves.toMatchObject({ ok: false, error: { code } });
  });
});
