import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

const rpcMock = vi.fn();
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve({ rpc: rpcMock }),
}));
vi.mock('@/lib/auth/session', () => ({
  getSession: () => Promise.resolve({ userId: 'u-1', organizationId: 'o-1' }),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  rateLimiters: { standard: {} },
}));

import { POST } from '../bulk/route';

beforeEach(() => {
  rpcMock.mockReset();
});

describe('POST /api/inventory/bulk', () => {
  it('forwards success shape', async () => {
    rpcMock.mockResolvedValueOnce({
      data: { ok: true, results: [{ change_id: 'c-1' }, { change_id: 'c-2' }] },
      error: null,
    });
    const req = new Request('http://test/api/inventory/bulk', {
      method: 'POST',
      body: JSON.stringify({
        changes: [
          { item: 'i-1', delta: 1, source: 'manual' },
          { item: 'i-2', delta: 2, source: 'manual' },
        ],
      }),
    });
    const res = await POST(req as unknown as NextRequest);
    const json = (await res.json()) as { data: { ok: boolean; results: unknown[] } };
    expect(res.status).toBe(200);
    expect(json.data.ok).toBe(true);
    expect(json.data.results.length).toBe(2);
  });

  it('forwards rolledBack failure shape with 400', async () => {
    rpcMock.mockResolvedValueOnce({
      data: {
        ok: false,
        rolledBack: true,
        attempted: 1,
        errors: [{ index: 0, error: 'forbidden' }],
      },
      error: null,
    });
    const req = new Request('http://test/api/inventory/bulk', {
      method: 'POST',
      body: JSON.stringify({ changes: [{ item: 'i-1', delta: 1, source: 'manual' }] }),
    });
    const res = await POST(req as unknown as NextRequest);
    expect(res.status).toBe(400);
  });
});
