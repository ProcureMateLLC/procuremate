// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';

const {
  createClientMock,
  ensureRetailerVendorMock,
  getSessionMock,
  requireUnlockedWorkspaceMock,
  assertSameOriginMock,
} = vi.hoisted(() => ({
  createClientMock: vi.fn(),
  ensureRetailerVendorMock: vi.fn(),
  getSessionMock: vi.fn(),
  requireUnlockedWorkspaceMock: vi.fn(),
  assertSameOriginMock: vi.fn(),
}));

vi.mock('@/lib/auth/session', () => ({ getSession: getSessionMock }));
// Pass-through: restock-gate-wiring.test.ts proves the route calls the gate.
vi.mock('@/lib/buy/restock-preview-access', () => ({
  requireRestockAccess: () => Promise.resolve(null),
}));
vi.mock('@/lib/billing/guard', () => ({ requireUnlockedWorkspace: requireUnlockedWorkspaceMock }));
vi.mock('@/lib/api/csrf', () => ({ assertSameOrigin: assertSameOriginMock }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: createClientMock }));
vi.mock('@/lib/ordering/orders-load', () => ({ ensureRetailerVendor: ensureRetailerVendorMock }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn() }));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }));

import { POST } from '../route';

const ITEM_ID = '11111111-1111-4111-8111-111111111111';
const context = { params: Promise.resolve({ id: ITEM_ID }) };
const LISTING = {
  productUrl: 'https://www.walmart.com/ip/Band-Aid/997682366',
  packPrice: 12.99,
  packSize: 12,
  shipping: 0,
};

function post(body: unknown): NextRequest {
  return new Request('http://test/api/inventory/item/store-listing', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }) as unknown as NextRequest;
}

let owned: { id: string } | null;
const inserted: unknown[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  inserted.length = 0;
  owned = { id: ITEM_ID };
  getSessionMock.mockResolvedValue({ userId: 'user-1', organizationId: 'org-1', role: 'manager' });
  requireUnlockedWorkspaceMock.mockResolvedValue(null);
  assertSameOriginMock.mockReturnValue(null);
  ensureRetailerVendorMock.mockResolvedValue({ id: 'v-walmart', name: 'Walmart' });
  createClientMock.mockResolvedValue({
    from: (table: string) => {
      if (table === 'vendor_prices') {
        return {
          insert: (row: unknown) => {
            inserted.push(row);
            return Promise.resolve({ error: null });
          },
        };
      }
      const chain: Record<string, unknown> = {};
      chain.select = () => chain;
      chain.eq = () => chain;
      chain.is = () => chain;
      chain.maybeSingle = () => Promise.resolve({ data: owned, error: null });
      return chain;
    },
  });
});

describe('POST /api/inventory/[id]/store-listing', () => {
  it('saves the listing as this item’s current price at the store’s own seller', async () => {
    const res = await POST(post(LISTING), context);

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      ok: true,
      data: { vendorId: 'v-walmart', vendorName: 'Walmart' },
    });
    expect(ensureRetailerVendorMock).toHaveBeenCalledWith(expect.anything(), 'org-1', 'walmart');
    expect(inserted).toEqual([
      {
        organization_id: 'org-1',
        vendor_id: 'v-walmart',
        inventory_item_id: ITEM_ID,
        unit_price: 1.08,
        pack_size: 12,
        shipping: 0,
        source: 'https://www.walmart.com/ip/Band-Aid/997682366',
        image_url: null,
        notes: 'Chosen in Search other stores',
      },
    ]);
  });

  it('saves the listing’s own photo with the price (PM-520)', async () => {
    const res = await POST(
      post({ ...LISTING, imageUrl: 'https://i5.walmartimages.com/seo/band-aid.jpeg' }),
      context,
    );
    expect(res.status).toBe(200);
    expect(inserted).toEqual([
      expect.objectContaining({ image_url: 'https://i5.walmartimages.com/seo/band-aid.jpeg' }),
    ]);
  });

  it('refuses staff before reading anything', async () => {
    getSessionMock.mockResolvedValue({ userId: 'u', organizationId: 'org-1', role: 'staff' });
    const res = await POST(post(LISTING), context);
    expect(res.status).toBe(403);
    expect(createClientMock).not.toHaveBeenCalled();
  });

  it('refuses a cross-site request', async () => {
    assertSameOriginMock.mockReturnValue(new Response(null, { status: 403 }));
    const res = await POST(post(LISTING), context);
    expect(res.status).toBe(403);
    expect(inserted).toEqual([]);
  });

  it('refuses a page that is not at a store the rail orders from', async () => {
    const res = await POST(
      post({ ...LISTING, productUrl: 'https://shop.example.com/p/1' }),
      context,
    );
    expect(res.status).toBe(422);
    expect(ensureRetailerVendorMock).not.toHaveBeenCalled();
    expect(inserted).toEqual([]);
  });

  it('names the case where one unit of a big pack rounds to under a cent', async () => {
    const res = await POST(post({ ...LISTING, packPrice: 0.99, packSize: 1000 }), context);
    expect(res.status).toBe(422);
    await expect(res.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'unit_price_too_small' },
    });
    expect(inserted).toEqual([]);
  });

  it('refuses a malformed listing', async () => {
    const res = await POST(post({ ...LISTING, packPrice: -1 }), context);
    expect(res.status).toBe(422);
    expect(inserted).toEqual([]);
  });

  it('answers 404 for an item outside the workspace or removed, writing nothing', async () => {
    owned = null;
    const res = await POST(post(LISTING), context);
    expect(res.status).toBe(404);
    expect(ensureRetailerVendorMock).not.toHaveBeenCalled();
    expect(inserted).toEqual([]);
  });
});
