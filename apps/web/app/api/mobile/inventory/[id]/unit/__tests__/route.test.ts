import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';

const mocks = vi.hoisted(() => ({
  checkRateLimit: vi.fn(),
  getSession: vi.fn(),
  requireUnlockedWorkspace: vi.fn(),
  updateInventoryMetadata: vi.fn(),
  capabilities: { item_edit: true },
  client: { from: vi.fn(), rpc: vi.fn() },
}));

vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/billing/guard', () => ({
  requireUnlockedWorkspace: mocks.requireUnlockedWorkspace,
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: () => Promise.resolve(mocks.client) }));
vi.mock('@/lib/mobile/bootstrap', () => ({ MOBILE_SERVER_CAPABILITIES: mocks.capabilities }));
vi.mock('@/lib/inventory/writes', () => ({
  updateInventoryMetadata: mocks.updateInventoryMetadata,
}));

import { PUT } from '../route';

const ITEM_ID = '11111111-1111-4111-8111-111111111111';

function request(body: unknown, version = String(MOBILE_API_VERSION)): NextRequest {
  return new Request(`https://api.procuremate.ai/api/mobile/inventory/${ITEM_ID}/unit`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'X-ProcureMate-Mobile-Version': version },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }) as NextRequest;
}

const item = (id = ITEM_ID) => ({ params: Promise.resolve({ id }) });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.capabilities.item_edit = true;
  mocks.getSession.mockResolvedValue({ userId: 'user-1', organizationId: 'org-1', role: 'staff' });
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.requireUnlockedWorkspace.mockResolvedValue(null);
  mocks.updateInventoryMetadata.mockResolvedValue(undefined);
});

describe('PUT /api/mobile/inventory/[id]/unit', () => {
  it('sets the room unit through the same write the web item edit uses, and nothing else', async () => {
    const response = await PUT(request({ unit: ' bottle ' }), item());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: { id: ITEM_ID, unit: 'bottle' },
    });
    // Only the unit: the RPC leaves every null it is handed unchanged.
    expect(mocks.updateInventoryMetadata).toHaveBeenCalledWith(mocks.client, {
      itemId: ITEM_ID,
      unit: 'bottle',
    });
  });

  it('refuses without a session, and an incompatible app before the rate limit', async () => {
    expect((await PUT(request({ unit: 'bottle' }, '0'), item())).status).toBe(409);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
    mocks.getSession.mockResolvedValue(null);
    expect((await PUT(request({ unit: 'bottle' }), item())).status).toBe(401);
    expect(mocks.updateInventoryMetadata).not.toHaveBeenCalled();
  });

  it('is turned off with the item edit release valve, before the workspace check', async () => {
    mocks.capabilities.item_edit = false;

    const response = await PUT(request({ unit: 'bottle' }), item());

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: 'capability_disabled' },
    });
    expect(mocks.requireUnlockedWorkspace).not.toHaveBeenCalled();
  });

  it('returns the rate limit’s and a locked workspace’s own answers', async () => {
    mocks.checkRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect((await PUT(request({ unit: 'bottle' }), item())).status).toBe(429);
    mocks.requireUnlockedWorkspace.mockResolvedValueOnce(new Response(null, { status: 402 }));
    expect((await PUT(request({ unit: 'bottle' }), item())).status).toBe(402);
    expect(mocks.updateInventoryMetadata).not.toHaveBeenCalled();
  });

  it('answers a malformed id as a missing item', async () => {
    expect((await PUT(request({ unit: 'bottle' }), item('nope'))).status).toBe(404);
    expect(mocks.updateInventoryMetadata).not.toHaveBeenCalled();
  });

  it.each([
    {},
    { unit: '' },
    { unit: '   ' },
    { unit: 'x'.repeat(51) },
    { unit: 'bottle', extra: 1 },
  ])('refuses the body %o with a 422', async (body) => {
    expect((await PUT(request(body), item())).status).toBe(422);
    expect(mocks.updateInventoryMetadata).not.toHaveBeenCalled();
  });

  it('refuses a malformed body with a 400', async () => {
    const response = await PUT(request('{nope'), item());

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'bad_json' },
    });
    expect(mocks.updateInventoryMetadata).not.toHaveBeenCalled();
  });

  it('refuses a 2 KiB body with payload_too_large before any write', async () => {
    const response = await PUT(request(JSON.stringify({ unit: 'bottle' }).padEnd(2048)), item());

    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'payload_too_large' },
    });
    expect(mocks.updateInventoryMetadata).not.toHaveBeenCalled();
  });

  it('accepts a valid body at the 1 KiB limit', async () => {
    const response = await PUT(request(JSON.stringify({ unit: 'bottle' }).padEnd(1024)), item());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: { id: ITEM_ID, unit: 'bottle' },
    });
    expect(mocks.updateInventoryMetadata).toHaveBeenCalledExactlyOnceWith(mocks.client, {
      itemId: ITEM_ID,
      unit: 'bottle',
    });
  });

  it('answers the RPC’s own refusal through the shared prefix table', async () => {
    mocks.updateInventoryMetadata.mockRejectedValue(new Error('forbidden: capability'));

    expect((await PUT(request({ unit: 'bottle' }), item())).status).toBe(403);
  });
});
