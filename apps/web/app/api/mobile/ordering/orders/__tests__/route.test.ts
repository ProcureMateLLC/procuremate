import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MOBILE_API_VERSION,
  computeMaxPriceCents,
  type MobilePlaceOrderInput,
} from '@procuremate/shared-types';
import type * as PlaceOrderModule from '@/lib/ordering/place-order';

const mocks = vi.hoisted(() => ({
  checkRateLimit: vi.fn(),
  createClient: vi.fn(),
  createServiceRoleClient: vi.fn(),
  getSession: vi.fn(),
  loadMobileRetailerOrders: vi.fn(),
  missingOrderingEnv: vi.fn(),
  placeRestockOrder: vi.fn(),
  requireRestockAccess: vi.fn(),
  requireUnlockedWorkspace: vi.fn(),
}));
const limiters = vi.hoisted(() => ({
  standard: { name: 'standard' },
  ordering: { name: 'ordering' },
}));
const logger = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
const client = vi.hoisted(() => ({ from: vi.fn(), rpc: vi.fn() }));
const service = vi.hoisted(() => ({ rpc: vi.fn() }));

vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/logger', () => ({ logger }));
vi.mock('@/lib/billing/guard', () => ({
  requireUnlockedWorkspace: mocks.requireUnlockedWorkspace,
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: mocks.createServiceRoleClient,
}));
vi.mock('@/lib/mobile/ordering-load', () => ({
  loadMobileRetailerOrders: mocks.loadMobileRetailerOrders,
}));
vi.mock('@/lib/ordering/config', () => ({ missingOrderingEnv: mocks.missingOrderingEnv }));
vi.mock('@/lib/ordering/place-order', async () => {
  const actual = await vi.importActual<typeof PlaceOrderModule>('@/lib/ordering/place-order');
  return { ...actual, placeRestockOrder: mocks.placeRestockOrder };
});
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: limiters,
}));
vi.mock('@/lib/buy/restock-preview-access', () => ({
  requireRestockAccess: mocks.requireRestockAccess,
}));

import { fail } from '@/lib/api/respond';
import { OrderRefusal } from '@/lib/ordering/place-order';
import { ProviderRejectedError, ProviderTimeoutError } from '@/lib/ordering/provider';
import { GET, POST, maxDuration } from '../route';

const LOCATION_ID = '11111111-1111-4111-8111-111111111111';
const ITEM_ID = '22222222-2222-4222-8222-222222222222';
const VENDOR_ID = '33333333-3333-4333-8333-333333333333';

// What the phone sends: the cart's line prices, never recomputed on a retry.
const lines: MobilePlaceOrderInput['lines'] = [
  {
    recommendationId: null,
    inventoryItemId: ITEM_ID,
    productUrl: 'https://www.amazon.com/dp/B000000001',
    quantity: 2,
    vendorId: VENDOR_ID,
    packSize: 24,
    unitPriceDollars: 1549 / 100,
  },
];
const order: MobilePlaceOrderInput = {
  locationId: LOCATION_ID,
  approvedTotalCents: computeMaxPriceCents([{ unitPriceCents: 1549, quantity: 2 }], 0),
  lines,
};

function get(version = String(MOBILE_API_VERSION)): NextRequest {
  return new Request('http://test/api/mobile/ordering/orders', {
    headers: { 'X-ProcureMate-Mobile-Version': version },
  }) as NextRequest;
}

function post(body: unknown = order, version = String(MOBILE_API_VERSION)): NextRequest {
  return new Request('http://test/api/mobile/ordering/orders', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-ProcureMate-Mobile-Version': version },
    body: JSON.stringify(body),
  }) as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSession.mockResolvedValue({ userId: 'user-1', organizationId: 'org-1', role: 'owner' });
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.requireUnlockedWorkspace.mockResolvedValue(null);
  mocks.requireRestockAccess.mockResolvedValue(null);
  mocks.createClient.mockResolvedValue(client);
  mocks.createServiceRoleClient.mockReturnValue(service);
  mocks.missingOrderingEnv.mockReturnValue(null);
  mocks.loadMobileRetailerOrders.mockResolvedValue({ orders: [] });
  mocks.placeRestockOrder.mockResolvedValue({
    alreadyPlaced: false,
    orderId: 'order-1',
    providerOrderId: 'zn-1',
    status: 'order_placed',
  });
});

describe('GET /api/mobile/ordering/orders', () => {
  it('answers 401 before the version check, and 409 mobile_version before the rate limit', async () => {
    mocks.getSession.mockResolvedValueOnce(null);
    expect((await GET(get('0'))).status).toBe(401);
    const stale = await GET(get('0'));
    expect(stale.status).toBe(409);
    await expect(stale.json()).resolves.toMatchObject({ error: { code: 'mobile_version' } });
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
  });

  it('returns the rate-limit and Restock refusals before reading', async () => {
    mocks.checkRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect((await GET(get())).status).toBe(429);
    expect(mocks.checkRateLimit).toHaveBeenCalledWith(limiters.standard, 'user-1');

    mocks.requireRestockAccess.mockResolvedValueOnce(
      fail('Restock is coming soon.', 403, 'restock_unavailable'),
    );
    const gated = await GET(get());
    expect(gated.status).toBe(403);
    await expect(gated.json()).resolves.toMatchObject({ error: { code: 'restock_unavailable' } });
    expect(mocks.loadMobileRetailerOrders).not.toHaveBeenCalled();
  });

  it('lists the session workspace’s unconfirmed orders', async () => {
    const response = await GET(get());
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, data: { orders: [] } });
    expect(mocks.loadMobileRetailerOrders).toHaveBeenCalledWith(client, 'org-1', expect.any(Date));
  });
});

describe('POST /api/mobile/ordering/orders', () => {
  it('waits as long as the web checkout does for the store', () => {
    expect(maxDuration).toBe(60);
  });

  it('answers 401 before the version check, and 409 mobile_version before anything else', async () => {
    mocks.getSession.mockResolvedValueOnce(null);
    expect((await POST(post(order, '0'))).status).toBe(401);
    const stale = await POST(post(order, '0'));
    expect(stale.status).toBe(409);
    await expect(stale.json()).resolves.toMatchObject({ error: { code: 'mobile_version' } });
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
    expect(mocks.placeRestockOrder).not.toHaveBeenCalled();
  });

  it('refuses staff: placing an order is an owner or manager decision', async () => {
    mocks.getSession.mockResolvedValue({ userId: 'u-2', organizationId: 'org-1', role: 'staff' });
    const response = await POST(post());
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: { message: 'Only owners and managers can place orders', code: 'capability' },
    });
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
    expect(mocks.placeRestockOrder).not.toHaveBeenCalled();
  });

  it('spends the ordering limiter, then checks billing and Restock, before anything is sent', async () => {
    mocks.checkRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect((await POST(post())).status).toBe(429);
    expect(mocks.checkRateLimit).toHaveBeenCalledWith(limiters.ordering, 'user-1');
    expect(mocks.requireUnlockedWorkspace).not.toHaveBeenCalled();

    mocks.requireUnlockedWorkspace.mockResolvedValueOnce(new Response(null, { status: 402 }));
    expect((await POST(post())).status).toBe(402);
    expect(mocks.requireRestockAccess).not.toHaveBeenCalled();

    mocks.requireRestockAccess.mockResolvedValueOnce(
      fail('Restock is coming soon.', 403, 'restock_unavailable'),
    );
    expect((await POST(post())).status).toBe(403);
    expect(mocks.placeRestockOrder).not.toHaveBeenCalled();
  });

  it('says ordering is not set up, with nothing sent', async () => {
    mocks.missingOrderingEnv.mockReturnValue('ZINC_API_KEY');
    const response = await POST(post());
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'not_configured' } });
    expect(mocks.placeRestockOrder).not.toHaveBeenCalled();
  });

  it.each([
    ['no lines', { ...order, lines: [] }],
    ['a zero total', { ...order, approvedTotalCents: 0 }],
    ['a building that is not a uuid', { ...order, locationId: 'main' }],
  ])('answers 422 for %s', async (_label, body) => {
    const response = await POST(post(body));
    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toMatchObject({ error: { message: 'Invalid order' } });
    expect(mocks.placeRestockOrder).not.toHaveBeenCalled();
  });

  it('places the phone’s order through the one placement seam', async () => {
    const response = await POST(post());
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: { status: 'placed', alreadyPlaced: false },
    });
    expect(mocks.placeRestockOrder).toHaveBeenCalledWith(client, service, {
      organizationId: 'org-1',
      locationId: LOCATION_ID,
      lines,
      approvedTotalCents: 3098,
    });
  });

  it('says so when this exact order was already placed today', async () => {
    mocks.placeRestockOrder.mockResolvedValue({
      alreadyPlaced: true,
      orderId: 'order-1',
      providerOrderId: null,
      status: 'placing',
    });
    await expect((await POST(post())).json()).resolves.toEqual({
      ok: true,
      data: { status: 'placing', alreadyPlaced: true },
    });
  });

  // The seam decides every refusal — an item already on the way, a changed
  // price, the store turning the order down, our credentials refused — for the
  // web cart, Argus and the phone alike; the route passes each on unchanged.
  it.each([
    [409, 'price_changed', 'Prices changed — review the cart and try again.'],
    [
      409,
      'already_on_the_way',
      "Gloves is already on the way, so nothing was sent. Order more once it's checked in.",
    ],
    [409, 'provider_rejected', 'Amazon did not accept this order: That product is out of stock.'],
    [503, 'not_configured', "Ordering isn't available right now. Nothing was sent."],
  ])('keeps a refusal’s own status and code (%i %s)', async (status, code, message) => {
    mocks.placeRestockOrder.mockRejectedValue(new OrderRefusal(status, code, message));
    const response = await POST(post());
    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toEqual({ ok: false, error: { message, code } });
  });

  // Zinc said the order already exists but it could not be found: an order MAY
  // exist, so this must never read as a refusal the phone would let someone retry.
  it('never reports an order that may exist as refused', async () => {
    mocks.placeRestockOrder.mockRejectedValue(
      new ProviderRejectedError('zinc', 'already_exists_unresolvable', 'Could not be retrieved.'),
    );
    const response = await POST(post());
    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'provider_error' } });
  });

  it('answers a store timeout as unconfirmed, not refused', async () => {
    mocks.placeRestockOrder.mockRejectedValue(new ProviderTimeoutError('zinc'));
    const response = await POST(post());
    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'provider_error' } });
  });

  it('never leaks an unexpected fault', async () => {
    mocks.placeRestockOrder.mockRejectedValue(new Error('connection reset'));
    const response = await POST(post());
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'internal' } });
  });
});
