import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';

const mocks = vi.hoisted(() => ({
  checkRateLimit: vi.fn(),
  createClient: vi.fn(),
  getSession: vi.fn(),
  loadMobileItemBuying: vi.fn(),
  requireRestockAccess: vi.fn(),
}));
const limiter = vi.hoisted(() => ({}));
const client = vi.hoisted(() => ({ from: vi.fn() }));

vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/mobile/item-buying-load', () => ({
  loadMobileItemBuying: mocks.loadMobileItemBuying,
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: limiter },
}));
vi.mock('@/lib/buy/restock-preview-access', () => ({
  requireRestockAccess: mocks.requireRestockAccess,
}));

import { fail } from '@/lib/api/respond';
import { GET } from '../route';

const ITEM_ID = '11111111-1111-4111-8111-111111111111';

function request(version = String(MOBILE_API_VERSION)): NextRequest {
  return new Request(`http://test/api/mobile/inventory/${ITEM_ID}/buying`, {
    headers: { 'X-ProcureMate-Mobile-Version': version },
  }) as NextRequest;
}
const context = (id = ITEM_ID) => ({ params: Promise.resolve({ id }) });

const buying = { price: null, timing: null, reorderBy: null, stores: { stores: [] } };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSession.mockResolvedValue({
    userId: 'user-1',
    organizationId: 'org-1',
    role: 'manager',
  });
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.requireRestockAccess.mockResolvedValue(null);
  mocks.createClient.mockResolvedValue(client);
  mocks.loadMobileItemBuying.mockResolvedValue(buying);
});

describe('GET /api/mobile/inventory/[id]/buying', () => {
  it('answers 401 before the version check when there is no session', async () => {
    mocks.getSession.mockResolvedValue(null);
    expect((await GET(request('0'), context())).status).toBe(401);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
  });

  it('answers 409 mobile_version to a stale build, before the rate limit', async () => {
    const response = await GET(request('0'), context());
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'mobile_version' } });
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
  });

  it('returns the rate-limit refusal before reading anything', async () => {
    mocks.checkRateLimit.mockResolvedValue(new Response(null, { status: 429 }));
    expect((await GET(request(), context())).status).toBe(429);
    expect(mocks.requireRestockAccess).not.toHaveBeenCalled();
    expect(mocks.loadMobileItemBuying).not.toHaveBeenCalled();
  });

  it('returns the Restock preview refusal as-is', async () => {
    mocks.requireRestockAccess.mockResolvedValue(
      fail('Restock is coming soon.', 403, 'restock_unavailable'),
    );
    const response = await GET(request(), context());
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: 'restock_unavailable' },
    });
    expect(mocks.loadMobileItemBuying).not.toHaveBeenCalled();
  });

  it('answers 404 for an id that is not a uuid, without reading', async () => {
    const response = await GET(request(), context('not-a-uuid'));
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'not_found' } });
    expect(mocks.loadMobileItemBuying).not.toHaveBeenCalled();
  });

  it('answers 404 for an item outside the workspace', async () => {
    mocks.loadMobileItemBuying.mockResolvedValue(null);
    const response = await GET(request(), context());
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'not_found' } });
  });

  it('reads the item for the session’s viewer', async () => {
    const response = await GET(request(), context());
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, data: buying });
    expect(mocks.loadMobileItemBuying).toHaveBeenCalledWith(
      client,
      { organizationId: 'org-1', userId: 'user-1', role: 'manager' },
      ITEM_ID,
      expect.any(Date),
    );
  });

  it('answers a failed read with the standard internal error, never an empty section', async () => {
    mocks.loadMobileItemBuying.mockRejectedValue(new Error('history unavailable'));
    const response = await GET(request(), context());
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'internal' } });
  });
});
