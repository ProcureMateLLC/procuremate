import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  createClient: vi.fn(),
  loadMobileRequests: vi.fn(),
  createRequests: vi.fn(),
  checkRateLimit: vi.fn(),
}));
const limiter = vi.hoisted(() => ({}));
const client = vi.hoisted(() => ({ from: vi.fn() }));

vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/api/idempotency', () => ({
  idempotencyKey: (request: Request) => request.headers.get('x-client-request-id'),
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/mobile/requests-load', () => ({ loadMobileRequests: mocks.loadMobileRequests }));
vi.mock('@/lib/requests/create-command', async () => ({
  ...(await vi.importActual('@/lib/requests/create-command')),
  createRequests: mocks.createRequests,
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: limiter },
}));

import { GET, POST } from '../route';

function request(version = String(MOBILE_API_VERSION)): NextRequest {
  return new Request('http://test/api/mobile/requests', {
    headers: { 'X-ProcureMate-Mobile-Version': version },
  }) as NextRequest;
}

function post(
  body: unknown,
  version = String(MOBILE_API_VERSION),
  clientRequestId?: string,
): NextRequest {
  return new Request('http://test/api/mobile/requests', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'https://attacker.example',
      'X-ProcureMate-Mobile-Version': version,
      ...(clientRequestId === undefined ? {} : { 'X-Client-Request-Id': clientRequestId }),
    },
    body: JSON.stringify(body),
  }) as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSession.mockResolvedValue({ userId: 'user-1', organizationId: 'org-1' });
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.createClient.mockResolvedValue(client);
  mocks.loadMobileRequests.mockResolvedValue({
    waiting: 0,
    items: [],
    compose: { sources: [], usuals: [], catalog: [], defaultSourceId: null },
  });
  mocks.createRequests.mockResolvedValue({ requested: 1, skipped: [], noteSaved: true });
});

describe('POST /api/mobile/requests', () => {
  const body = {
    fromLocationId: '11111111-1111-4111-8111-111111111111',
    items: [
      {
        productKey: '22222222-2222-4222-8222-222222222222',
        productName: 'Gloves',
        quantity: 4,
      },
    ],
    note: 'Evening shift',
  };

  it('accepts bearer-style cross-origin input and derives identity from the session', async () => {
    const response = await POST(post(body, String(MOBILE_API_VERSION), 'create-1'));
    expect(response.status).toBe(200);
    expect(mocks.createRequests).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1', organizationId: 'org-1' }),
      body,
      'create-1',
    );
    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: { requested: 1, skipped: [], noteSaved: true },
    });
  });

  it('requires a durable request id before dispatch', async () => {
    expect((await POST(post(body))).status).toBe(400);
    expect(mocks.createRequests).not.toHaveBeenCalled();
  });

  it('rejects identity fields, duplicate/malformed lines, and incompatible versions', async () => {
    expect((await POST(post({ ...body, organizationId: 'other' }))).status).toBe(422);
    expect((await POST(post({ ...body, items: [] }))).status).toBe(422);
    expect((await POST(post({ ...body, items: [body.items[0], body.items[0]] }))).status).toBe(422);
    expect((await POST(post(body, '0'))).status).toBe(409);
    expect(mocks.createRequests).not.toHaveBeenCalled();
  });
});

describe('GET /api/mobile/requests', () => {
  it('rejects unauthenticated and incompatible clients before reads', async () => {
    mocks.getSession.mockResolvedValueOnce(null);
    expect((await GET(request('0'))).status).toBe(401);
    expect(mocks.createClient).not.toHaveBeenCalled();

    mocks.getSession.mockResolvedValue({ userId: 'user-1', organizationId: 'org-1' });
    expect((await GET(request('0'))).status).toBe(409);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
  });

  it('honors rate limiting and passes only server session scope to the loader', async () => {
    mocks.checkRateLimit.mockResolvedValueOnce(new Response('limited', { status: 429 }));
    expect((await GET(request())).status).toBe(429);
    expect(mocks.createClient).not.toHaveBeenCalled();

    mocks.checkRateLimit.mockResolvedValue(null);
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect(mocks.checkRateLimit).toHaveBeenCalledWith(limiter, 'user-1');
    expect(mocks.loadMobileRequests).toHaveBeenCalledWith(client, 'org-1', 'user-1');
  });

  it('uses the standard error envelope', async () => {
    mocks.loadMobileRequests.mockRejectedValue(new Error('offline'));
    const response = await GET(request());
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: {
        message: 'Something went wrong on our end. Please try again.',
        code: 'internal',
      },
    });
  });
});
