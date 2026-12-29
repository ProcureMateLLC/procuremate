import { describe, it, expect, vi, beforeEach } from 'vitest';

const getSession = vi.fn();
vi.mock('@/lib/auth/session', () => ({ getSession: () => getSession() }));
vi.mock('@/lib/billing/guard', () => ({ requireUnlockedWorkspace: () => Promise.resolve(null) }));
vi.mock('@/lib/api/csrf', () => ({ assertSameOrigin: () => null }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  rateLimiters: { ai: {} },
}));
const assertAiCredit = vi.fn();
vi.mock('@/lib/ai-credit/gate', () => ({ assertAiCredit: () => assertAiCredit() }));
const requireRestockAccess = vi.fn();
vi.mock('@/lib/buy/restock-preview-access', () => ({
  requireRestockAccess: () => requireRestockAccess(),
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: () => Promise.resolve({}) }));
const loadConnections = vi.fn();
vi.mock('@/lib/ordering/connections-load', () => ({
  loadConnections: (...a: unknown[]) => loadConnections(...a),
}));
const getEnv = vi.fn();
vi.mock('@/lib/env', () => ({ getEnv: () => getEnv() }));
const searchZincProducts = vi.fn();
vi.mock('@/lib/ordering/providers/zinc/catalog', () => ({
  searchZincProducts: (...a: unknown[]) => searchZincProducts(...a),
}));
vi.mock('@/lib/logger', () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import { MOBILE_API_VERSION, MOBILE_API_VERSION_HEADER } from '@procuremate/shared-types';
import { POST } from '../product-search/route';
import {
  ProviderAuthError,
  ProviderRejectedError,
  ProviderTimeoutError,
  ProviderTransientError,
} from '@/lib/ordering/provider';

const ADMIN = { userId: 'u-1', organizationId: 'org-1', role: 'owner' };

function req(body: unknown, headers: Record<string, string> = {}) {
  return { json: () => Promise.resolve(body), headers: new Headers(headers) } as never;
}
const body = async (res: Response) =>
  (await res.json()) as {
    ok: boolean;
    data?: {
      query: string;
      searchedRetailers: number;
      offers: { retailer: string; title: string; imageUrl: string | null }[];
    };
    error?: { message: string; code?: string };
  };

const listing = (retailer: string) => ({
  retailer,
  title: `Gauze at ${retailer}`,
  brand: null,
  imageUrl: `https://img.${retailer}.test/g.jpg`,
  priceCents: 1200,
  shipPriceCents: 0,
  url: `https://www.${retailer}.com/dp/B000`,
});

beforeEach(() => {
  vi.clearAllMocks();
  getSession.mockResolvedValue(ADMIN);
  assertAiCredit.mockResolvedValue(null);
  requireRestockAccess.mockResolvedValue(null);
  loadConnections.mockResolvedValue([]);
  getEnv.mockReturnValue({ ZINC_API_KEY: 'zn_test_key', ZINC_WEBHOOK_SECRET: 'configured' });
  searchZincProducts.mockImplementation((_q: string, retailer: string) =>
    Promise.resolve([listing(retailer)]),
  );
});

describe('POST /api/buy/product-search', () => {
  it('401s without a session, before spending anything', async () => {
    getSession.mockResolvedValue(null);
    expect((await POST(req({ q: 'gauze' }))).status).toBe(401);
    expect(searchZincProducts).not.toHaveBeenCalled();
  });

  it('403s for staff — searching stores spends money to answer', async () => {
    getSession.mockResolvedValue({ ...ADMIN, role: 'staff' });
    expect((await POST(req({ q: 'gauze' }))).status).toBe(403);
    expect(searchZincProducts).not.toHaveBeenCalled();
  });

  it('refuses when the org is out of AI credit, rather than failing mid-search', async () => {
    assertAiCredit.mockResolvedValue(new Response(null, { status: 402 }));
    expect((await POST(req({ q: 'gauze' }))).status).toBe(402);
    expect(searchZincProducts).not.toHaveBeenCalled();
  });

  it('respects the restock preview gate', async () => {
    requireRestockAccess.mockResolvedValue(new Response(null, { status: 403 }));
    expect((await POST(req({ q: 'gauze' }))).status).toBe(403);
    expect(searchZincProducts).not.toHaveBeenCalled();
  });

  it('searches existing catalogue listings when checkout webhooks are not configured', async () => {
    getEnv.mockReturnValue({ ZINC_API_KEY: 'zn_test_key' });
    const res = await POST(req({ q: 'gauze' }));
    expect(res.status).toBe(200);
    expect(searchZincProducts).toHaveBeenCalled();
  });

  it('says plainly when the store provider is not configured', async () => {
    getEnv.mockReturnValue({});
    const res = await POST(req({ q: 'gauze' }));
    expect(res.status).toBe(503);
    expect((await body(res)).error?.code).toBe('not_configured');
    expect(searchZincProducts).not.toHaveBeenCalled();
  });

  it.each([{ q: '' }, { q: 'ab' }, {}])('422s on an unsearchable query %j', async (payload) => {
    expect((await POST(req(payload))).status).toBe(422);
    expect(searchZincProducts).not.toHaveBeenCalled();
  });

  it('asks each searched retailer once and returns the buyable listings with their photos', async () => {
    const res = await POST(req({ q: 'gauze' }));
    expect(res.status).toBe(200);
    expect(searchZincProducts).toHaveBeenCalledTimes(3);
    const payload = await body(res);
    expect(payload.data?.offers.map((o) => o.retailer).sort()).toEqual([
      'amazon',
      'homedepot',
      'walmart',
    ]);
    expect(payload.data?.offers[0]).toMatchObject({
      title: expect.stringMatching(/^Gauze at /),
      imageUrl: expect.stringMatching(/^https:\/\/img\./),
    });
  });

  it('asks the stores the workspace has linked first', async () => {
    loadConnections.mockResolvedValue([{ retailer: 'ebay', status: 'active' }]);
    await POST(req({ q: 'gauze' }));
    expect(searchZincProducts.mock.calls.map((c) => c[1])).toEqual(['ebay', 'amazon', 'walmart']);
  });

  it('keeps the other stores when one retailer throws', async () => {
    searchZincProducts.mockImplementation((_q: string, retailer: string) =>
      retailer === 'walmart'
        ? Promise.reject(new Error('walmart down'))
        : Promise.resolve([listing(retailer)]),
    );
    const res = await POST(req({ q: 'gauze' }));
    expect(res.status).toBe(200);
    const payload = await body(res);
    expect(payload.data?.offers).toHaveLength(2);
    expect(payload.data?.searchedRetailers).toBe(2);
    expect(res.headers.get('X-ProcureMate-Search-Status')).toBe('partial');
  });

  it.each([
    new ProviderTimeoutError('zinc'),
    new ProviderAuthError('zinc', 'private credential detail'),
    new ProviderTransientError('zinc', 'quota exhausted'),
    new ProviderRejectedError('zinc', 'invalid_response', 'Malformed reply'),
  ])('returns a safe retryable failure when every store fails: %s', async (error) => {
    searchZincProducts.mockRejectedValue(error);
    const res = await POST(req({ q: 'gauze' }));
    expect(res.status).toBe(503);
    expect(await body(res)).toEqual({
      ok: false,
      error: {
        code: 'provider_unavailable',
        message: 'Store search is unavailable right now. Please try again.',
      },
    });
    expect(searchZincProducts).toHaveBeenCalledTimes(3);
  });

  it.each([true, false])('keeps one successful store, with offers=%s', async (hasOffers) => {
    searchZincProducts.mockImplementation((_q: string, retailer: string) =>
      retailer === 'amazon'
        ? Promise.resolve(hasOffers ? [listing(retailer)] : [])
        : Promise.reject(new ProviderTimeoutError('zinc')),
    );
    const res = await POST(req({ q: 'gauze' }));
    expect(res.status).toBe(200);
    const payload = await body(res);
    expect(Object.keys(payload.data!).sort()).toEqual(['offers', 'query', 'searchedRetailers']);
    expect(payload.data?.searchedRetailers).toBe(1);
    expect(payload.data?.offers).toHaveLength(hasOffers ? 1 : 0);
    expect(res.headers.get('X-ProcureMate-Search-Status')).toBe('partial');
  });

  // The phone calls this shared route too. A browser sends no version header and
  // passes; a phone build the server no longer speaks to is told to update
  // before anything is spent.
  it('tells a stale phone build to update, before searching', async () => {
    const res = await POST(req({ q: 'gauze' }, { [MOBILE_API_VERSION_HEADER]: '0' }));
    expect(res.status).toBe(409);
    expect((await body(res)).error?.code).toBe('mobile_version');
    expect(searchZincProducts).not.toHaveBeenCalled();
  });

  it('answers a current phone build like the web', async () => {
    const res = await POST(
      req({ q: 'gauze' }, { [MOBILE_API_VERSION_HEADER]: String(MOBILE_API_VERSION) }),
    );
    expect(res.status).toBe(200);
  });

  // The phone parses each offer with a strict schema: a new field here breaks
  // every installed build, so the shape is pinned.
  it('answers each offer in exactly the shape the phone parses', async () => {
    const payload = (await (await POST(req({ q: 'gauze' }))).json()) as {
      data: { query: string; searchedRetailers: number; offers: Record<string, unknown>[] };
    };
    expect(Object.keys(payload.data).sort()).toEqual(['offers', 'query', 'searchedRetailers']);
    expect(Object.keys(payload.data.offers[0]!).sort()).toEqual([
      'brand',
      'imageUrl',
      'packPrice',
      'packSize',
      'productUrl',
      'retailer',
      'retailerLabel',
      'shipping',
      'title',
      'unitPrice',
    ]);
    // The listing's own price, for one purchase.
    expect(payload.data.offers[0]!.packPrice).toBe(12);
  });

  it('returns an empty list rather than an error when nothing is buyable', async () => {
    searchZincProducts.mockResolvedValue([]);
    const res = await POST(req({ q: 'gauze' }));
    expect(res.status).toBe(200);
    expect((await body(res)).data?.offers).toEqual([]);
    expect(res.headers.get('X-ProcureMate-Search-Status')).toBe('complete');
  });
});
