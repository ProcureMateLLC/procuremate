import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';
import type { StoreComparisonRequest } from '@/lib/buy/compare-stores-load';
import type { StoreComparison } from '@/lib/buy/compare-stores-model';

const sessionMock = vi.hoisted(() => vi.fn());
const restockGateMock = vi.hoisted(() => vi.fn<() => Promise<Response | null>>());
const standardLimitMock = vi.hoisted(() => vi.fn<() => Promise<Response | null>>());
const supabase = vi.hoisted(() => ({ client: 'user-scoped' }));

vi.mock('@/lib/auth/session', () => ({ getSession: sessionMock }));

// Restock preview gate: controllable here so these suites can test the route
// both ways. The guard's own behavior is covered in
// lib/buy/__tests__/restock-preview-access.test.ts, and that every gated route
// still calls it is covered in app/api/__tests__/restock-gate-wiring.test.ts.
vi.mock('@/lib/buy/restock-preview-access', () => ({ requireRestockAccess: restockGateMock }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: standardLimitMock,
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: () => Promise.resolve(supabase) }));
// The comparison itself is lib/buy/__tests__/compare-stores-load and
// lib/pricing/__tests__/vendor-offers-load; the days of stock left are
// lib/buy-agent/__tests__/reorder-by-load.
vi.mock('@/lib/buy/compare-stores-load', () => ({ loadStoreComparison: vi.fn() }));
vi.mock('@/lib/buy-agent/reorder-by-load', () => ({ loadProductDaysOfStockLeft: vi.fn() }));
vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { loadStoreComparison } from '@/lib/buy/compare-stores-load';
import { loadProductDaysOfStockLeft } from '@/lib/buy-agent/reorder-by-load';
import { logger } from '@/lib/logger';
import { GET, maxDuration } from '../route';

const ITEM = '11111111-1111-4111-8111-111111111111';
const ctx = (id = ITEM) => ({ params: Promise.resolve({ id }) });
const req = (headers: Record<string, string> = {}) =>
  new Request('http://test/', { method: 'GET', headers }) as unknown as NextRequest;

const comparison: StoreComparison = {
  rows: [
    {
      vendorId: 'v1',
      vendorName: 'ShopA',
      packSize: 1,
      packPrice: 4,
      perUnit: 4,
      arrivalDays: null,
      available: null,
      source: 'stored',
      tooLate: false,
      orderable: false,
      needsVerification: false,
      retailer: null,
      productUrl: 'https://shopa.test/p',
      isBest: true,
      meta: 'Price from 3 days ago',
    },
  ],
  notes: [],
};

/** What the route asked the comparison loader for. */
function askedFor(): StoreComparisonRequest {
  const call = vi.mocked(loadStoreComparison).mock.calls[0];
  if (!call) throw new Error('the comparison was never loaded');
  return call[1];
}

beforeEach(() => {
  vi.clearAllMocks();
  sessionMock.mockResolvedValue({ userId: 'u-1', organizationId: 'o-1', role: 'owner' });
  restockGateMock.mockResolvedValue(null);
  standardLimitMock.mockResolvedValue(null);
  vi.mocked(loadStoreComparison).mockResolvedValue(comparison);
  vi.mocked(loadProductDaysOfStockLeft).mockResolvedValue(7);
});

describe('GET /api/inventory/[id]/vendor-offers — gates', () => {
  it('allows the live store check the time it can take', () => {
    expect(maxDuration).toBe(30);
  });

  it('refuses without a session, before reading anything', async () => {
    sessionMock.mockResolvedValue(null);
    const res = await GET(req(), ctx());
    expect(res.status).toBe(401);
    expect(loadStoreComparison).not.toHaveBeenCalled();
  });

  it('refuses a cross-origin request, since it can spend credit', async () => {
    const res = await GET(
      req({ origin: 'https://evil.example', 'x-forwarded-host': 'test' }),
      ctx(),
    );
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('csrf');
    expect(loadStoreComparison).not.toHaveBeenCalled();
  });

  it('refuses a link from another site that carries no Origin or Referer', async () => {
    // A top-level navigation sends the Lax session cookie but no Origin, and a
    // noreferrer link drops the Referer: only the fetch metadata tells.
    const res = await GET(
      req({ 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' }),
      ctx(),
    );
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('csrf');
    expect(loadStoreComparison).not.toHaveBeenCalled();
  });

  it('refuses opening the address directly, even from this site', async () => {
    const res = await GET(
      req({ 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'navigate' }),
      ctx(),
    );
    expect(res.status).toBe(403);
    expect(loadStoreComparison).not.toHaveBeenCalled();
  });

  it('answers the modal’s own same-origin fetch', async () => {
    const res = await GET(
      req({ 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors' }),
      ctx(),
    );
    expect(res.status).toBe(200);
    expect(loadStoreComparison).toHaveBeenCalledOnce();
  });

  it('passes the rate limiter’s refusal through', async () => {
    standardLimitMock.mockResolvedValue(new Response(null, { status: 429 }));
    const res = await GET(req(), ctx());
    expect(res.status).toBe(429);
    expect(loadStoreComparison).not.toHaveBeenCalled();
  });

  it('passes the Restock gate’s refusal through', async () => {
    restockGateMock.mockResolvedValue(new Response(null, { status: 403 }));
    const res = await GET(req(), ctx());
    expect(res.status).toBe(403);
    expect(loadStoreComparison).not.toHaveBeenCalled();
  });

  it('answers 404 for an id that is not a uuid', async () => {
    const res = await GET(req(), ctx('not-a-uuid'));
    expect(res.status).toBe(404);
    expect(loadStoreComparison).not.toHaveBeenCalled();
  });
});

describe('GET /api/inventory/[id]/vendor-offers — the comparison', () => {
  it('returns the rows and notes for the viewer’s own org and role', async () => {
    const res = await GET(req(), ctx());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, data: comparison });
    expect(vi.mocked(loadStoreComparison).mock.calls[0]![0]).toBe(supabase);
    const asked = askedFor();
    expect(asked).toMatchObject({
      organizationId: 'o-1',
      itemId: ITEM,
      viewer: { userId: 'u-1', role: 'owner' },
    });
    expect(asked.daysOfStockLeft).toBeTypeOf('function');
  });

  it('dates the quotes with the clock of the request', async () => {
    const before = Date.now();
    await GET(req(), ctx());
    const at = Date.parse(askedFor().now);
    expect(at).toBeGreaterThanOrEqual(before);
    expect(at).toBeLessThanOrEqual(Date.now());
  });

  it('measures “Too late” against the days left its Buy card dates, on the same clock', async () => {
    await GET(req(), ctx());
    const asked = askedFor();
    // The route does not read it up front: the loader asks only when a live
    // price gives an arrival, since the answer reads the whole workspace.
    expect(loadProductDaysOfStockLeft).not.toHaveBeenCalled();

    await expect(asked.daysOfStockLeft?.()).resolves.toBe(7);
    expect(loadProductDaysOfStockLeft).toHaveBeenCalledTimes(1);
    expect(loadProductDaysOfStockLeft).toHaveBeenCalledWith(supabase, 'o-1', {
      itemId: ITEM,
      now: new Date(asked.now),
    });
  });

  it('a failed usage read only drops the “Too late” marking, never the comparison', async () => {
    vi.mocked(loadProductDaysOfStockLeft).mockRejectedValue(new Error('statement timeout'));
    await GET(req(), ctx());

    await expect(askedFor().daysOfStockLeft?.()).resolves.toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('days of stock left'),
      expect.objectContaining({ itemId: ITEM, error: 'statement timeout' }),
    );
  });

  it('maps a failed read through the error envelope', async () => {
    vi.mocked(loadStoreComparison).mockRejectedValue(new Error('connection reset'));
    const res = await GET(req(), ctx());
    expect(res.status).toBe(500);
    expect(((await res.json()) as { ok: boolean }).ok).toBe(false);
  });
});
