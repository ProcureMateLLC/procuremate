import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

const rpcMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve({ rpc: rpcMock, from: vi.fn() }),
}));
vi.mock('@/lib/auth/session', () => ({
  getSession: () => Promise.resolve({ userId: 'u-1', organizationId: 'o-1' }),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  rateLimiters: { standard: {} },
}));

import { POST } from '../route';

beforeEach(() => rpcMock.mockReset());

describe('POST /api/org-settings', () => {
  it('calls set_org_setting RPC with key and value', async () => {
    rpcMock.mockResolvedValueOnce({ data: null, error: null });
    const req = new Request('http://test/api/org-settings', {
      method: 'POST',
      body: JSON.stringify({ key: 'optimization.default_mode', value: 'cheapest' }),
    });
    const res = await POST(req as unknown as NextRequest);
    expect(rpcMock).toHaveBeenCalledWith('set_org_setting', {
      p_key: 'optimization.default_mode',
      p_value: 'cheapest',
    });
    expect(res.status).toBe(200);
  });

  it('returns 422 when key is not in the enum', async () => {
    const req = new Request('http://test/api/org-settings', {
      method: 'POST',
      body: JSON.stringify({ key: 'bogus.key', value: 'x' }),
    });
    const res = await POST(req as unknown as NextRequest);
    expect(rpcMock).not.toHaveBeenCalled();
    expect(res.status).toBe(422);
  });

  it('refuses the retired medium confidence threshold, which nothing reads', async () => {
    const req = new Request('http://test/api/org-settings', {
      method: 'POST',
      body: JSON.stringify({ key: 'vision.confidence_medium_threshold', value: 0.6 }),
    });
    const res = await POST(req as unknown as NextRequest);
    expect(rpcMock).not.toHaveBeenCalled();
    expect(res.status).toBe(422);
  });

  it('refuses the auto-approve confidence threshold, which no current reading uses', async () => {
    const req = new Request('http://test/api/org-settings', {
      method: 'POST',
      body: JSON.stringify({ key: 'vision.confidence_high_threshold', value: 0.9 }),
    });
    const res = await POST(req as unknown as NextRequest);
    expect(rpcMock).not.toHaveBeenCalled();
    expect(res.status).toBe(422);
  });

  it('returns 403 when RPC raises forbidden:capability', async () => {
    rpcMock.mockResolvedValueOnce({
      data: null,
      error: { message: 'forbidden: capability' },
    });
    const req = new Request('http://test/api/org-settings', {
      method: 'POST',
      body: JSON.stringify({ key: 'optimization.default_mode', value: 'smart' }),
    });
    const res = await POST(req as unknown as NextRequest);
    expect(res.status).toBe(403);
  });
});
