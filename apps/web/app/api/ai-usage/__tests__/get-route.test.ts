import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  createClient: vi.fn(),
  checkRateLimit: vi.fn(),
  loadCreditState: vi.fn(),
}));
const limiter = vi.hoisted(() => ({}));
const client = vi.hoisted(() => ({ rpc: vi.fn() }));

vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/ai-credit/balance-load', () => ({ loadCreditState: mocks.loadCreditState }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: limiter },
}));

import type { NextRequest } from 'next/server';
import { GET } from '../route';

function request(version: string | null = null): NextRequest {
  return new Request('https://api.procuremate.ai/api/ai-usage', {
    headers: version === null ? {} : { 'X-ProcureMate-Mobile-Version': version },
  }) as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSession.mockResolvedValue({
    userId: 'user-1',
    organizationId: 'org-1',
    role: 'staff',
  });
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.createClient.mockResolvedValue(client);
  mocks.loadCreditState.mockResolvedValue({
    includedMicros: 10_000_000,
    includedUsedMicros: 4_300_000,
    includedRemainingMicros: 5_700_000,
    purchasedRemainingMicros: 0,
    availableMicros: 5_700_000,
    pctUsed: 43,
    blocked: false,
  });
});

describe('GET /api/ai-usage', () => {
  it('reports the credit position in micros for the signed-in organization only', async () => {
    const response = await GET(request());

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      ok: true,
      data: {
        included_micros: 10_000_000,
        included_used_micros: 4_300_000,
        available_micros: 5_700_000,
        pct_used: 43,
        blocked: false,
      },
    });
    expect(mocks.loadCreditState).toHaveBeenCalledWith(client, 'org-1');
  });

  it('authenticates before reading or rate limiting', async () => {
    mocks.getSession.mockResolvedValueOnce(null);
    expect((await GET(request())).status).toBe(401);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
    expect(mocks.loadCreditState).not.toHaveBeenCalled();
  });

  it('honors rate limiting', async () => {
    mocks.checkRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect((await GET(request())).status).toBe(429);
    expect(mocks.createClient).not.toHaveBeenCalled();
  });

  // Shared web/mobile read: a browser caller (no header) passes untouched,
  // while a request identifying itself as mobile must match the contract.
  it('enforces the mobile contract only on callers that claim it', async () => {
    expect((await GET(request('0'))).status).toBe(409);
    expect(mocks.loadCreditState).not.toHaveBeenCalled();

    expect((await GET(request(String(MOBILE_API_VERSION)))).status).toBe(200);
  });

  it('surfaces a blocked balance so the handheld can say AI is paused', async () => {
    mocks.loadCreditState.mockResolvedValue({
      includedMicros: 10_000_000,
      includedUsedMicros: 10_000_000,
      includedRemainingMicros: 0,
      purchasedRemainingMicros: 0,
      availableMicros: 0,
      pctUsed: 100,
      blocked: true,
    });

    const body = await (await GET(request())).json();
    expect(body.data).toMatchObject({ blocked: true, pct_used: 100, available_micros: 0 });
  });
});
