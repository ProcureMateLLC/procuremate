import { describe, it, expect, vi, beforeEach } from 'vitest';

const rpcMock = vi.hoisted(() => vi.fn());
const fromMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve({ rpc: rpcMock, from: fromMock }),
}));
vi.mock('@/lib/auth/session', () => ({
  getSession: () => Promise.resolve({ userId: 'u1', organizationId: 'o1' }),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  rateLimiters: { standard: {} },
}));

import { POST } from '../[id]/resolve/route';
import type { NextRequest } from 'next/server';

beforeEach(() => {
  rpcMock.mockReset();
  fromMock.mockReset();
});

function mockOpenConflict(conflict: { id: string } | null) {
  fromMock.mockImplementation((table: string) => {
    if (table === 'inventory_conflicts') {
      return {
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        is: vi.fn().mockReturnThis(),
        order: vi.fn().mockReturnThis(),
        limit: vi.fn().mockReturnThis(),
        maybeSingle: () => Promise.resolve({ data: conflict, error: null }),
      };
    }
    return {} as never;
  });
}

describe('POST /api/inventory/conflicts/[id]/resolve', () => {
  it('resolves the latest open conflict for the item', async () => {
    mockOpenConflict({ id: 'c1' });
    rpcMock.mockResolvedValueOnce({ data: null, error: null });
    const req = new Request(
      'http://test/api/inventory/conflicts/11111111-1111-4111-8111-111111111111/resolve',
      {
        method: 'POST',
        body: JSON.stringify({ chosen: 'b' }),
      },
    );
    const res = await POST(req as unknown as NextRequest, {
      params: Promise.resolve({ id: '11111111-1111-4111-8111-111111111111' }),
    });
    expect(rpcMock).toHaveBeenCalledWith('resolve_conflict', {
      p_conflict: 'c1',
      p_resolution: { chosen: 'b' },
    });
    expect(res.status).toBe(200);
  });

  it('returns 404 with no_open_conflict code when no open conflict exists', async () => {
    mockOpenConflict(null);
    const req = new Request(
      'http://test/api/inventory/conflicts/11111111-1111-4111-8111-111111111111/resolve',
      {
        method: 'POST',
        body: JSON.stringify({ chosen: 'a' }),
      },
    );
    const res = await POST(req as unknown as NextRequest, {
      params: Promise.resolve({ id: '11111111-1111-4111-8111-111111111111' }),
    });
    expect(res.status).toBe(404);
    // `code` moved from the top level to inside `error`, because this branch
    // now speaks the envelope like the rest of the file. The old assertion
    // described the defect faithfully — `error` was a bare string, so mobile's
    // `body.error.message` read `undefined` — which is why it passed while the
    // client showed a blank message. Status is unchanged; that is what the web
    // modal keys off.
    const body = (await res.json()) as { ok: boolean; error: { message: string; code: string } };
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe('no_open_conflict');
    expect(body.error.message).toBe('No open conflict for this item');
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('passes custom count through to RPC', async () => {
    mockOpenConflict({ id: 'c2' });
    rpcMock.mockResolvedValueOnce({ data: null, error: null });
    const req = new Request(
      'http://test/api/inventory/conflicts/22222222-2222-4222-8222-222222222222/resolve',
      {
        method: 'POST',
        body: JSON.stringify({ chosen: 'custom', count: 12 }),
      },
    );
    await POST(req as unknown as NextRequest, {
      params: Promise.resolve({ id: '22222222-2222-4222-8222-222222222222' }),
    });
    expect(rpcMock).toHaveBeenCalledWith('resolve_conflict', {
      p_conflict: 'c2',
      p_resolution: { chosen: 'custom', count: 12 },
    });
  });

  it('returns 403 when RPC raises forbidden: capability', async () => {
    mockOpenConflict({ id: 'c3' });
    rpcMock.mockResolvedValueOnce({
      data: null,
      error: { message: 'forbidden: capability' },
    });
    const req = new Request(
      'http://test/api/inventory/conflicts/33333333-3333-4333-8333-333333333333/resolve',
      {
        method: 'POST',
        body: JSON.stringify({ chosen: 'a' }),
      },
    );
    const res = await POST(req as unknown as NextRequest, {
      params: Promise.resolve({ id: '33333333-3333-4333-8333-333333333333' }),
    });
    expect(res.status).toBe(403);
  });
});
