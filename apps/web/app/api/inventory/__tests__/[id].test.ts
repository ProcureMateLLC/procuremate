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

import { GET, PATCH, DELETE } from '../[id]/route';

beforeEach(() => {
  vi.clearAllMocks();
  getSession.mockResolvedValue({ userId: 'u-1', organizationId: 'o-1' });
  checkRateLimit.mockResolvedValue(null);
  requireUnlockedWorkspace.mockResolvedValue(null);
});

describe('PATCH /api/inventory/[id]', () => {
  it('calls update_inventory_metadata when metadata fields are provided', async () => {
    rpcMock.mockResolvedValueOnce({ data: null, error: null });
    const req = new Request('http://test/api/inventory/11111111-1111-4111-8111-111111111111', {
      method: 'PATCH',
      body: JSON.stringify({ display_name: 'New', category: 'cat' }),
    });
    const res = await PATCH(req as unknown as NextRequest, {
      params: Promise.resolve({ id: '11111111-1111-4111-8111-111111111111' }),
    });
    expect(rpcMock).toHaveBeenCalledWith('update_inventory_metadata', {
      p_item: '11111111-1111-4111-8111-111111111111',
      p_display_name: 'New',
      p_category: 'cat',
      p_zone_id: null,
      p_reorder_point: null,
      p_unit: null,
      p_primary_vendor: null,
      p_brand: null,
    });
    expect(res.status).toBe(200);
  });

  it.each([2_147_483_648, -1, 1.5])('rejects invalid int4 par %s', async (reorderPoint) => {
    const req = new Request('http://test/api/inventory/11111111-1111-4111-8111-111111111111', {
      method: 'PATCH',
      body: JSON.stringify({ reorder_point: reorderPoint }),
    });
    const res = await PATCH(req as unknown as NextRequest, {
      params: Promise.resolve({ id: '11111111-1111-4111-8111-111111111111' }),
    });
    expect(res.status).toBe(422);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('maps malformed JSON to 400 without RPC work', async () => {
    const req = new Request('http://test/api/inventory/11111111-1111-4111-8111-111111111111', {
      method: 'PATCH',
      body: '{',
    });
    const res = await PATCH(req as unknown as NextRequest, {
      params: Promise.resolve({ id: '11111111-1111-4111-8111-111111111111' }),
    });
    expect(res.status).toBe(400);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it.each([
    ['forbidden: inventory.adjust required', 403, 'forbidden'],
    ['not found: inventory item', 404, 'not_found'],
    ['invalid: bad reorder point', 422, 'invalid'],
  ])('maps supported metadata RPC error %s', async (message, status, code) => {
    rpcMock.mockResolvedValueOnce({ data: null, error: { message } });
    const req = new Request('http://test/api/inventory/11111111-1111-4111-8111-111111111111', {
      method: 'PATCH',
      body: JSON.stringify({ reorder_point: 8 }),
    });
    const res = await PATCH(req as unknown as NextRequest, {
      params: Promise.resolve({ id: '11111111-1111-4111-8111-111111111111' }),
    });
    expect(res.status).toBe(status);
    await expect(res.json()).resolves.toMatchObject({ ok: false, error: { code } });
  });
});

describe('/api/inventory/[id] rejects a non-uuid id (PM-280)', () => {
  it('GET → 404 without touching the DB', async () => {
    const res = await GET({} as never, { params: Promise.resolve({ id: 'attribution' }) });
    expect(res.status).toBe(404);
    expect(rpcMock).not.toHaveBeenCalled();
  });
  it('PATCH → 404', async () => {
    const req = new Request('http://test/api/inventory/attribution', {
      method: 'PATCH',
      body: '{}',
    });
    const res = await PATCH(req as unknown as NextRequest, {
      params: Promise.resolve({ id: 'attribution' }),
    });
    expect(res.status).toBe(404);
  });
  it('DELETE → 404', async () => {
    const req = new Request('http://test/api/inventory/attribution', { method: 'DELETE' });
    const res = await DELETE(req as unknown as NextRequest, {
      params: Promise.resolve({ id: 'attribution' }),
    });
    expect(res.status).toBe(404);
  });
});

describe('DELETE /api/inventory/[id]', () => {
  it('returns 401 before billing, rate, and RPC work', async () => {
    getSession.mockResolvedValue(null);
    const req = new Request('http://test/api/inventory/11111111-1111-4111-8111-111111111111', {
      method: 'DELETE',
    });
    const res = await DELETE(req as unknown as NextRequest, {
      params: Promise.resolve({ id: '11111111-1111-4111-8111-111111111111' }),
    });
    expect(res.status).toBe(401);
    expect(requireUnlockedWorkspace).not.toHaveBeenCalled();
    expect(checkRateLimit).not.toHaveBeenCalled();
    expect(rpcMock).not.toHaveBeenCalled();
  });

  // Both the undo toast and bulk delete send `{"reason": null}` when the user
  // doesn't type a reason — the schema must accept null, not just undefined.
  it('accepts a null reason (the no-reason delete path)', async () => {
    rpcMock.mockResolvedValueOnce({ data: null, error: null });
    const req = new Request('http://test/api/inventory/11111111-1111-4111-8111-111111111111', {
      method: 'DELETE',
      body: JSON.stringify({ reason: null }),
    });
    const res = await DELETE(req as unknown as NextRequest, {
      params: Promise.resolve({ id: '11111111-1111-4111-8111-111111111111' }),
    });
    expect(rpcMock).toHaveBeenCalledWith('soft_remove_inventory_item', {
      p_item: '11111111-1111-4111-8111-111111111111',
      p_reason: null,
    });
    expect(res.status).toBe(204);
    await expect(res.text()).resolves.toBe('');
  });

  it('accepts an empty body', async () => {
    rpcMock.mockResolvedValueOnce({ data: null, error: null });
    const req = new Request('http://test/api/inventory/11111111-1111-4111-8111-111111111111', {
      method: 'DELETE',
    });
    const res = await DELETE(req as unknown as NextRequest, {
      params: Promise.resolve({ id: '11111111-1111-4111-8111-111111111111' }),
    });
    expect(rpcMock).toHaveBeenCalledWith('soft_remove_inventory_item', {
      p_item: '11111111-1111-4111-8111-111111111111',
      p_reason: null,
    });
    expect(res.status).toBe(204);
    await expect(res.text()).resolves.toBe('');
  });

  it('calls soft_remove_inventory_item with reason', async () => {
    rpcMock.mockResolvedValueOnce({ data: null, error: null });
    const req = new Request('http://test/api/inventory/11111111-1111-4111-8111-111111111111', {
      method: 'DELETE',
      body: JSON.stringify({ reason: 'discontinued' }),
    });
    const res = await DELETE(req as unknown as NextRequest, {
      params: Promise.resolve({ id: '11111111-1111-4111-8111-111111111111' }),
    });
    expect(rpcMock).toHaveBeenCalledWith('soft_remove_inventory_item', {
      p_item: '11111111-1111-4111-8111-111111111111',
      p_reason: 'discontinued',
    });
    expect(res.status).toBe(204);
    // A removal writes no count, so the low-stock alert is refreshed directly.
    expect(scheduleLowStockRefresh).toHaveBeenCalledWith('o-1');
  });

  it('maps malformed JSON to 400 without RPC work', async () => {
    const req = new Request('http://test/api/inventory/11111111-1111-4111-8111-111111111111', {
      method: 'DELETE',
      body: '{',
    });
    const res = await DELETE(req as unknown as NextRequest, {
      params: Promise.resolve({ id: '11111111-1111-4111-8111-111111111111' }),
    });
    expect(res.status).toBe(400);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it.each([
    ['forbidden: inventory.soft_remove required', 403, 'forbidden'],
    ['not found: inventory item', 404, 'not_found'],
    ['invalid: item cannot be removed', 422, 'invalid'],
  ])('maps supported remove RPC error %s', async (message, status, code) => {
    rpcMock.mockResolvedValueOnce({ data: null, error: { message } });
    const req = new Request('http://test/api/inventory/11111111-1111-4111-8111-111111111111', {
      method: 'DELETE',
    });
    const res = await DELETE(req as unknown as NextRequest, {
      params: Promise.resolve({ id: '11111111-1111-4111-8111-111111111111' }),
    });
    expect(res.status).toBe(status);
    await expect(res.json()).resolves.toMatchObject({ ok: false, error: { code } });
  });
});
