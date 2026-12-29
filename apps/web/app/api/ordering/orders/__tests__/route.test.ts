import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { computeMaxPriceCents } from '@procuremate/shared-types';
import type * as PlaceOrderModule from '@/lib/ordering/place-order';

/**
 * PM-633 / P27-A4: the web cart's checkout gates. It spends the customer's own
 * money, so each gate must refuse before the placement seam runs. What happens
 * once the seam runs is covered in ../../__tests__/place-order.test.ts, which
 * passes these gates through.
 */

const mocks = vi.hoisted(() => ({
  assertSameOrigin: vi.fn(),
  checkRateLimit: vi.fn(),
  createClient: vi.fn(),
  createServiceRoleClient: vi.fn(),
  getSession: vi.fn(),
  missingOrderingEnv: vi.fn(),
  placeRestockOrder: vi.fn(),
  requireRestockAccess: vi.fn(),
  requireUnlockedWorkspace: vi.fn(),
}));
const limiters = vi.hoisted(() => ({
  standard: { name: 'standard' },
  ordering: { name: 'ordering' },
}));
const client = vi.hoisted(() => ({ from: vi.fn(), rpc: vi.fn() }));
const service = vi.hoisted(() => ({ rpc: vi.fn() }));

vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/api/csrf', () => ({ assertSameOrigin: mocks.assertSameOrigin }));
vi.mock('@/lib/billing/guard', () => ({
  requireUnlockedWorkspace: mocks.requireUnlockedWorkspace,
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: mocks.createServiceRoleClient,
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
import { POST } from '../route';

const LOCATION_ID = '11111111-1111-4111-8111-111111111111';
const ITEM_ID = '22222222-2222-4222-8222-222222222222';

const order = {
  locationId: LOCATION_ID,
  approvedTotalCents: computeMaxPriceCents([{ unitPriceCents: 2399, quantity: 2 }], 0),
  lines: [
    {
      recommendationId: null,
      inventoryItemId: ITEM_ID,
      productUrl: 'https://www.amazon.com/dp/B000Q65224',
      quantity: 2,
      packSize: 12,
      unitPriceDollars: 23.99,
    },
  ],
};

const post = (body: unknown = order): NextRequest =>
  new Request('http://test/api/ordering/orders', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }) as NextRequest;

beforeEach(() => {
  vi.resetAllMocks();
  mocks.getSession.mockResolvedValue({ userId: 'user-1', organizationId: 'org-1', role: 'owner' });
  mocks.assertSameOrigin.mockReturnValue(null);
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.requireUnlockedWorkspace.mockResolvedValue(null);
  mocks.requireRestockAccess.mockResolvedValue(null);
  mocks.createClient.mockResolvedValue(client);
  mocks.createServiceRoleClient.mockReturnValue(service);
  mocks.missingOrderingEnv.mockReturnValue(null);
  mocks.placeRestockOrder.mockResolvedValue({
    alreadyPlaced: false,
    orderId: 'order-1',
    providerOrderId: 'zinc-req-1',
    status: 'placed',
  });
});

const body = async (res: Response) => (await res.json()) as Record<string, unknown>;

describe('POST /api/ordering/orders — gates before any spend', () => {
  it('refuses a signed-out request', async () => {
    mocks.getSession.mockResolvedValue(null);
    expect((await POST(post())).status).toBe(401);
    expect(mocks.placeRestockOrder).not.toHaveBeenCalled();
  });

  it('refuses staff, who cannot spend the workspace’s money', async () => {
    mocks.getSession.mockResolvedValue({ userId: 'u', organizationId: 'org-1', role: 'staff' });
    const res = await POST(post());
    expect(res.status).toBe(403);
    expect(await body(res)).toMatchObject({ error: { code: 'capability' } });
    expect(mocks.placeRestockOrder).not.toHaveBeenCalled();
  });

  it.each([
    [
      'the Restock gate',
      () =>
        mocks.requireRestockAccess.mockResolvedValue(
          fail('Restock is coming soon.', 403, 'restock_unavailable'),
        ),
      403,
    ],
    [
      'a cross-site request',
      () => mocks.assertSameOrigin.mockReturnValue(fail('Forbidden', 403)),
      403,
    ],
    [
      'the money rate limit (fails closed)',
      () => mocks.checkRateLimit.mockResolvedValue(new Response(null, { status: 503 })),
      503,
    ],
    [
      'a locked workspace',
      () => mocks.requireUnlockedWorkspace.mockResolvedValue(new Response(null, { status: 402 })),
      402,
    ],
    [
      'ordering not configured',
      () => mocks.missingOrderingEnv.mockReturnValue('ZINC_API_KEY'),
      503,
    ],
  ])('stops at %s before placing anything', async (_label, arrange, status) => {
    arrange();
    expect((await POST(post())).status).toBe(status);
    expect(mocks.placeRestockOrder).not.toHaveBeenCalled();
  });

  it('uses the ordering limiter, keyed to the person', async () => {
    await POST(post());
    expect(mocks.checkRateLimit).toHaveBeenCalledWith(limiters.ordering, 'user-1');
  });

  it.each([
    ['no lines', { ...order, lines: [] }],
    ['a zero total', { ...order, approvedTotalCents: 0 }],
    ['too many packs on a line', { ...order, lines: [{ ...order.lines[0], quantity: 10_000 }] }],
    ['a non-URL product', { ...order, lines: [{ ...order.lines[0], productUrl: 'nope' }] }],
  ])('refuses %s as an invalid order', async (_label, invalid) => {
    expect((await POST(post(invalid))).status).toBe(422);
    expect(mocks.placeRestockOrder).not.toHaveBeenCalled();
  });
});
