import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  createClient: vi.fn(),
  checkRateLimit: vi.fn(),
}));
const standardLimiter = vi.hoisted(() => ({}));

vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: standardLimiter },
}));

import { GET, POST } from '../route';

function request(method: 'GET' | 'POST', version?: string): NextRequest {
  return new Request('http://test/api/chat/threads', {
    method,
    headers: version === undefined ? undefined : { 'X-ProcureMate-Mobile-Version': version },
    ...(method === 'POST' ? { body: JSON.stringify({}) } : {}),
  }) as NextRequest;
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.getSession.mockResolvedValue({ userId: 'user-1', organizationId: 'org-1' });
  mocks.checkRateLimit.mockResolvedValue(null);
});

describe('/api/chat/threads mobile version compatibility', () => {
  it('rejects an incompatible mobile GET before rate limiting or reading', async () => {
    mocks.checkRateLimit.mockResolvedValueOnce(new Response(null, { status: 418 }));

    const response = await GET(request('GET', '0'));

    expect(response.status).toBe(409);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
    expect(mocks.createClient).not.toHaveBeenCalled();
  });

  it.each([
    ['GET', (req: NextRequest) => GET(req)],
    ['POST', (req: NextRequest) => POST(req)],
  ] as const)(
    'keeps browser %s requests without a mobile version header available',
    async (method, call) => {
      mocks.checkRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));

      const response = await call(request(method));

      expect(response.status).toBe(429);
      expect(mocks.checkRateLimit).toHaveBeenCalledWith(standardLimiter, 'user-1');
    },
  );

  it('continues to reject an incompatible mobile POST before rate limiting', async () => {
    const response = await POST(request('POST', '0'));

    expect(response.status).toBe(409);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
  });
});
