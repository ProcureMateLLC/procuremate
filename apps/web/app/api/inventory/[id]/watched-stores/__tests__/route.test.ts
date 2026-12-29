// @vitest-environment node
import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  requireUnlockedWorkspace: vi.fn(),
  hasCapability: vi.fn(),
  requireRestockAccess: vi.fn(),
  checkRateLimit: vi.fn(),
  createClient: vi.fn(),
  rpc: vi.fn(),
}));

vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/billing/guard', () => ({
  requireUnlockedWorkspace: mocks.requireUnlockedWorkspace,
}));
vi.mock('@/lib/auth/capabilities', () => ({ hasCapability: mocks.hasCapability }));
// The guard's own logic lives in lib/buy/__tests__/restock-preview-access.test.ts
// and its wiring in app/api/__tests__/restock-gate-wiring.test.ts; here it is a
// switch so the route's handling of a refusal can be tested.
vi.mock('@/lib/buy/restock-preview-access', () => ({
  requireRestockAccess: mocks.requireRestockAccess,
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn() }));
vi.mock('@/lib/logger', () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

import { PUT } from '../route';

const ITEM = '11111111-1111-4111-8111-111111111111';
const STORE_A = '22222222-2222-4222-8222-222222222222';
const STORE_B = '33333333-3333-4333-8333-333333333333';
const context = (id = ITEM) => ({ params: Promise.resolve({ id }) });

function put(body: unknown, headers: Record<string, string> = {}): NextRequest {
  return new Request('https://app.example/api/inventory/x/watched-stores', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }) as unknown as NextRequest;
}

async function errorOf(res: Response) {
  const json = (await res.json()) as { ok: false; error: { message: string; code?: string } };
  return { status: res.status, ...json.error };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSession.mockResolvedValue({
    userId: 'user-1',
    organizationId: 'org-1',
    role: 'manager',
  });
  mocks.requireUnlockedWorkspace.mockResolvedValue(null);
  mocks.hasCapability.mockResolvedValue(true);
  mocks.requireRestockAccess.mockResolvedValue(null);
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.createClient.mockResolvedValue({ rpc: mocks.rpc });
  mocks.rpc.mockResolvedValue({ data: [STORE_A, STORE_B], error: null });
});

describe('PUT /api/inventory/[id]/watched-stores — gates', () => {
  it('refuses without a session', async () => {
    mocks.getSession.mockResolvedValue(null);
    expect((await PUT(put({ vendorIds: [] }), context())).status).toBe(401);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('refuses a cross-origin request', async () => {
    const res = await PUT(
      put({ vendorIds: [] }, { origin: 'https://evil.example', 'x-forwarded-host': 'app.example' }),
      context(),
    );
    expect(await errorOf(res)).toMatchObject({ status: 403, code: 'csrf' });
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('refuses a locked workspace', async () => {
    mocks.requireUnlockedWorkspace.mockResolvedValue(new Response(null, { status: 402 }));
    expect((await PUT(put({ vendorIds: [] }), context())).status).toBe(402);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('answers 404 for an id that is not an item id', async () => {
    expect((await PUT(put({ vendorIds: [] }), context('attribution'))).status).toBe(404);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('refuses staff before anything is written', async () => {
    mocks.hasCapability.mockResolvedValue(false);
    const res = await PUT(put({ vendorIds: [STORE_A] }), context());
    expect(await errorOf(res)).toEqual({
      status: 403,
      code: 'capability',
      message: 'Only owners and managers can choose which stores to watch',
    });
    expect(mocks.hasCapability).toHaveBeenCalledWith({ rpc: mocks.rpc }, 'user-1', 'vendor.manage');
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('returns the Restock refusal unchanged', async () => {
    mocks.requireRestockAccess.mockResolvedValue(new Response(null, { status: 403 }));
    expect((await PUT(put({ vendorIds: [STORE_A] }), context())).status).toBe(403);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('returns the rate limit refusal unchanged', async () => {
    mocks.checkRateLimit.mockResolvedValue(new Response(null, { status: 429 }));
    expect((await PUT(put({ vendorIds: [STORE_A] }), context())).status).toBe(429);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
});

describe('PUT /api/inventory/[id]/watched-stores — the body', () => {
  it.each([
    ['a store id that is not a uuid', { vendorIds: ['not-a-uuid'] }],
    [
      'more than 20 stores',
      {
        vendorIds: Array.from(
          { length: 21 },
          (_, i) => `44444444-4444-4444-8444-${String(i).padStart(12, '0')}`,
        ),
      },
    ],
    ['an extra key', { vendorIds: [STORE_A], watching: true }],
    ['no store list at all', {}],
  ])('rejects %s', async (_label, body) => {
    expect((await PUT(put(body), context())).status).toBe(422);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('rejects a body that is not JSON', async () => {
    expect((await PUT(put('{nope'), context())).status).toBe(400);
  });
});

describe('PUT /api/inventory/[id]/watched-stores — saving', () => {
  it('sets the watched set and returns what the database now watches', async () => {
    const res = await PUT(put({ vendorIds: [STORE_B, STORE_A] }), context());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      data: { watchedVendorIds: [STORE_A, STORE_B] },
    });
    expect(mocks.rpc).toHaveBeenCalledWith('set_price_watches', {
      p_item: ITEM,
      p_vendor_ids: [STORE_B, STORE_A],
    });
  });

  it.each([
    ['forbidden: only an owner or manager can choose which stores to watch', 403, 'forbidden'],
    ['not found: item', 404, 'not_found'],
    ['invalid: that store is not in your organization', 422, 'invalid'],
  ])('maps the RPC refusal "%s" to %i', async (message, status, code) => {
    mocks.rpc.mockResolvedValue({ data: null, error: { message } });
    expect(await errorOf(await PUT(put({ vendorIds: [STORE_A] }), context()))).toMatchObject({
      status,
      code,
    });
  });

  it('never leaks an unexpected database error', async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { message: 'deadlock detected' } });
    const err = await errorOf(await PUT(put({ vendorIds: [STORE_A] }), context()));
    expect(err).toMatchObject({ status: 500, code: 'internal' });
    expect(err.message).not.toContain('deadlock');
  });
});
