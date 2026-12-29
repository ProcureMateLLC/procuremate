import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

const rpcMock = vi.hoisted(() => vi.fn());
const maybeSingleMock = vi.hoisted(() => vi.fn());
const fromMock = vi.hoisted(() =>
  vi.fn(() => ({
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    maybeSingle: maybeSingleMock,
  })),
);

vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve({ rpc: rpcMock, from: fromMock }),
}));
vi.mock('@/lib/auth/session', () => ({
  getSession: () => Promise.resolve({ userId: 'u-1', organizationId: 'o-1', role: 'owner' }),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  rateLimiters: { standard: {} },
}));

const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

beforeEach(() => {
  rpcMock.mockReset();
  maybeSingleMock.mockReset();
  fromMock.mockClear();
});

// ── GET ──────────────────────────────────────────────────────────────────────

describe('GET /api/reorder-proposals/[id]', () => {
  it('returns 404 when proposal not found', async () => {
    const { GET } = await import('../route');
    maybeSingleMock.mockResolvedValueOnce({ data: null, error: null });
    const res = await GET({} as NextRequest, ctx('p-1'));
    expect(res.status).toBe(404);
  });

  it('returns 409 when proposal is not pending', async () => {
    const { GET } = await import('../route');
    maybeSingleMock.mockResolvedValueOnce({
      data: {
        id: 'p-1',
        inventory_item_id: 'i-1',
        suggested_value: 40,
        basis: { burnRatePerDay: 2, leadDays: 3, source: 'engine v1' },
        status: 'accepted',
        inventory_items: { display_name: 'Gloves', reorder_point: null },
      },
      error: null,
    });
    const res = await GET({} as NextRequest, ctx('p-1'));
    expect(res.status).toBe(409);
  });

  it('returns proposal data for a pending proposal', async () => {
    const { GET } = await import('../route');
    maybeSingleMock.mockResolvedValueOnce({
      data: {
        id: 'p-1',
        inventory_item_id: 'i-1',
        suggested_value: 40,
        basis: { burnRatePerDay: 2, leadDays: 3, source: 'engine v1' },
        status: 'pending',
        inventory_items: { display_name: 'Gloves', reorder_point: 10 },
      },
      error: null,
    });
    const res = await GET({} as NextRequest, ctx('p-1'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: unknown };
    expect(body.data).toMatchObject({
      id: 'p-1',
      itemName: 'Gloves',
      suggestedValue: 40,
      currentReorderPoint: 10,
    });
  });
});

// ── ACCEPT ───────────────────────────────────────────────────────────────────

describe('POST /api/reorder-proposals/[id]/accept', () => {
  it('calls confirm_reorder_threshold with suggestedValue', async () => {
    const { POST } = await import('../accept/route');
    rpcMock.mockResolvedValueOnce({ error: null });
    const req = new Request('http://test/', {
      method: 'POST',
      body: JSON.stringify({ finalValue: 40 }),
    });
    const res = await POST(req as unknown as NextRequest, ctx('p-1'));
    expect(rpcMock).toHaveBeenCalledWith('confirm_reorder_threshold', {
      p_proposal: 'p-1',
      p_final: 40,
    });
    expect(res.status).toBe(200);
  });

  it('returns 403 on capability error', async () => {
    const { POST } = await import('../accept/route');
    rpcMock.mockResolvedValueOnce({
      error: { message: 'forbidden: capability' },
    });
    const req = new Request('http://test/', {
      method: 'POST',
      body: JSON.stringify({ finalValue: 40 }),
    });
    const res = await POST(req as unknown as NextRequest, ctx('p-1'));
    expect(res.status).toBe(403);
  });
});

// ── REJECT ───────────────────────────────────────────────────────────────────

describe('POST /api/reorder-proposals/[id]/reject', () => {
  it('calls reject_reorder_threshold', async () => {
    const { POST } = await import('../reject/route');
    rpcMock.mockResolvedValueOnce({ error: null });
    const req = new Request('http://test/', { method: 'POST' });
    const res = await POST(req as unknown as NextRequest, ctx('p-1'));
    expect(rpcMock).toHaveBeenCalledWith('reject_reorder_threshold', {
      p_proposal: 'p-1',
    });
    expect(res.status).toBe(200);
  });

  it('returns 403 on capability error', async () => {
    const { POST } = await import('../reject/route');
    rpcMock.mockResolvedValueOnce({
      error: { message: 'forbidden: capability' },
    });
    const req = new Request('http://test/', { method: 'POST' });
    const res = await POST(req as unknown as NextRequest, ctx('p-1'));
    expect(res.status).toBe(403);
  });
});
