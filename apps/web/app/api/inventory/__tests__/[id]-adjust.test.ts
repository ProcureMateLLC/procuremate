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

import { POST } from '../[id]/adjust/route';

beforeEach(() => {
  rpcMock.mockReset();
});

describe('POST /api/inventory/[id]/adjust', () => {
  it('calls apply_inventory_change_v2 with user_stated proof for manual source', async () => {
    rpcMock.mockResolvedValueOnce({ data: 'change-1', error: null });
    const req = new Request('http://test/api/inventory/i-1/adjust', {
      method: 'POST',
      body: JSON.stringify({ delta: -3, source: 'manual' }),
    });
    const res = await POST(req as unknown as NextRequest, {
      params: Promise.resolve({ id: '11111111-1111-4111-8111-111111111111' }),
    });
    expect(rpcMock).toHaveBeenCalledWith('apply_inventory_change_v2', {
      p_item: '11111111-1111-4111-8111-111111111111',
      p_delta: -3,
      p_source: 'manual',
      p_resolution_proof: { kind: 'user_stated', ref_id: null },
    });
    expect(res.status).toBe(200);
  });

  it('returns 422 when source is not a known enum value', async () => {
    const req = new Request('http://test/api/inventory/i-1/adjust', {
      method: 'POST',
      body: JSON.stringify({ delta: 1, source: 'bogus' }),
    });
    const res = await POST(req as unknown as NextRequest, {
      params: Promise.resolve({ id: '11111111-1111-4111-8111-111111111111' }),
    });
    expect(rpcMock).not.toHaveBeenCalled();
    expect(res.status).toBe(422);
  });
});
