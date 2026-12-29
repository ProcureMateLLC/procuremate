import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION, type MobileWatchInput } from '@procuremate/shared-types';
import type * as WatchCommandsModule from '@/lib/pricing/watch-commands';

const mocks = vi.hoisted(() => ({
  checkRateLimit: vi.fn(),
  createClient: vi.fn(),
  getSession: vi.fn(),
  hasCapability: vi.fn(),
  requireRestockAccess: vi.fn(),
  requireUnlockedWorkspace: vi.fn(),
  setWatchedStores: vi.fn(),
}));
const limiter = vi.hoisted(() => ({}));
const client = vi.hoisted(() => ({ from: vi.fn(), rpc: vi.fn() }));

vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/auth/capabilities', () => ({ hasCapability: mocks.hasCapability }));
vi.mock('@/lib/billing/guard', () => ({
  requireUnlockedWorkspace: mocks.requireUnlockedWorkspace,
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/pricing/watch-commands', async (importOriginal) => ({
  ...(await importOriginal<typeof WatchCommandsModule>()),
  setWatchedStores: mocks.setWatchedStores,
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: limiter },
}));
vi.mock('@/lib/buy/restock-preview-access', () => ({
  requireRestockAccess: mocks.requireRestockAccess,
}));

import { fail } from '@/lib/api/respond';
import { PUT } from '../route';

const ITEM_ID = '11111111-1111-4111-8111-111111111111';
const vendor = (n: number) => `${String(n).padStart(8, '0')}-2222-4222-8222-222222222222`;

function request(
  body: unknown = { vendorIds: [vendor(1)] } satisfies MobileWatchInput,
  version = String(MOBILE_API_VERSION),
): NextRequest {
  return new Request(`http://test/api/mobile/inventory/${ITEM_ID}/watch`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'X-ProcureMate-Mobile-Version': version },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }) as NextRequest;
}
const context = (id = ITEM_ID) => ({ params: Promise.resolve({ id }) });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSession.mockResolvedValue({
    userId: 'user-1',
    organizationId: 'org-1',
    role: 'manager',
  });
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.requireUnlockedWorkspace.mockResolvedValue(null);
  mocks.requireRestockAccess.mockResolvedValue(null);
  mocks.createClient.mockResolvedValue(client);
  mocks.hasCapability.mockResolvedValue(true);
  mocks.setWatchedStores.mockResolvedValue({ watchedVendorIds: [vendor(1)] });
});

describe('PUT /api/mobile/inventory/[id]/watch', () => {
  it('checks session, version, role, rate, billing and Restock before anything is written', async () => {
    mocks.getSession.mockResolvedValueOnce(null);
    expect((await PUT(request(undefined, '0'), context())).status).toBe(401);

    const stale = await PUT(request(undefined, '0'), context());
    expect(stale.status).toBe(409);
    await expect(stale.json()).resolves.toMatchObject({ error: { code: 'mobile_version' } });

    mocks.checkRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect((await PUT(request(), context())).status).toBe(429);
    expect(mocks.requireUnlockedWorkspace).not.toHaveBeenCalled();

    mocks.requireUnlockedWorkspace.mockResolvedValueOnce(new Response(null, { status: 402 }));
    expect((await PUT(request(), context())).status).toBe(402);
    expect(mocks.requireRestockAccess).not.toHaveBeenCalled();

    mocks.requireRestockAccess.mockResolvedValueOnce(
      fail('Restock is coming soon.', 403, 'restock_unavailable'),
    );
    const gated = await PUT(request(), context());
    expect(gated.status).toBe(403);
    await expect(gated.json()).resolves.toMatchObject({
      error: { code: 'restock_unavailable' },
    });

    expect(mocks.setWatchedStores).not.toHaveBeenCalled();
  });

  it('refuses staff before spending the rate limit', async () => {
    mocks.getSession.mockResolvedValue({ userId: 'u-2', organizationId: 'org-1', role: 'staff' });
    const response = await PUT(request(), context());
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'capability' } });
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
    expect(mocks.setWatchedStores).not.toHaveBeenCalled();
  });

  it('refuses anyone without the vendor capability', async () => {
    mocks.hasCapability.mockResolvedValue(false);
    const response = await PUT(request(), context());
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: {
        message: 'Only owners and managers can choose which stores to watch',
        code: 'capability',
      },
    });
    expect(mocks.hasCapability).toHaveBeenCalledWith(client, 'user-1', 'vendor.manage');
    expect(mocks.setWatchedStores).not.toHaveBeenCalled();
  });

  it('answers 404 for an id that is not a uuid', async () => {
    expect((await PUT(request(), context('nope'))).status).toBe(404);
    expect(mocks.setWatchedStores).not.toHaveBeenCalled();
  });

  it.each([
    ['more than 20 stores', { vendorIds: Array.from({ length: 21 }, (_, i) => vendor(i)) }],
    ['an extra key', { vendorIds: [vendor(1)], watching: true }],
    ['an id that is not a uuid', { vendorIds: ['store-1'] }],
  ])('answers 422 for %s', async (_label, body) => {
    expect((await PUT(request(body), context())).status).toBe(422);
    expect(mocks.setWatchedStores).not.toHaveBeenCalled();
  });

  it('answers 400 for a body that is not JSON', async () => {
    expect((await PUT(request('{'), context())).status).toBe(400);
  });

  it('sets the whole watched set and returns what the server now holds', async () => {
    const response = await PUT(request({ vendorIds: [vendor(1), vendor(2)] }), context());
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: { watchedVendorIds: [vendor(1)] },
    });
    expect(mocks.setWatchedStores).toHaveBeenCalledWith(client, {
      itemId: ITEM_ID,
      vendorIds: [vendor(1), vendor(2)],
    });
  });

  it('turns a controlled refusal from set_price_watches into its answer', async () => {
    mocks.setWatchedStores.mockRejectedValue(new Error('forbidden: not your store'));
    const response = await PUT(request(), context());
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'forbidden' } });
  });

  it('never leaks an unexpected fault', async () => {
    mocks.setWatchedStores.mockRejectedValue(new Error('connection reset'));
    const response = await PUT(request(), context());
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'internal' } });
  });
});
