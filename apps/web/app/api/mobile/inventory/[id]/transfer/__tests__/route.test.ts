import type { NextRequest } from 'next/server';
import type * as TransferCommandModule from '@/lib/inventory/transfer-command';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';

const mocks = vi.hoisted(() => ({
  checkRateLimit: vi.fn(),
  createClient: vi.fn(),
  executeInventoryTransfer: vi.fn(),
  getSession: vi.fn(),
  hasCapability: vi.fn(),
  requireUnlockedWorkspace: vi.fn(),
}));
const limiter = vi.hoisted(() => ({}));
const client = vi.hoisted(() => ({ from: vi.fn(), rpc: vi.fn() }));

vi.mock('@/lib/auth/capabilities', () => ({ hasCapability: mocks.hasCapability }));
vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/billing/guard', () => ({
  requireUnlockedWorkspace: mocks.requireUnlockedWorkspace,
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: limiter },
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/api/idempotency', () => ({
  idempotencyKey: (request: Request) => request.headers.get('x-client-request-id'),
}));
vi.mock('@/lib/mobile/bootstrap', () => ({
  MOBILE_SERVER_CAPABILITIES: { internal_transfer: true },
}));
vi.mock('@/lib/inventory/transfer-command', async () => {
  const actual = await vi.importActual<typeof TransferCommandModule>(
    '@/lib/inventory/transfer-command',
  );
  return { ...actual, executeInventoryTransfer: mocks.executeInventoryTransfer };
});

import { TransferCommandError } from '@/lib/inventory/transfer-command';
import { POST } from '../route';

const FROM_ITEM_ID = '11111111-1111-4111-8111-111111111111';
const TO_ROOM_ID = '22222222-2222-4222-8222-222222222222';
const TRANSFER_ID = '33333333-3333-4333-8333-333333333333';
const REQUEST_ID = '44444444-4444-4444-8444-444444444444';
const context = { params: Promise.resolve({ id: FROM_ITEM_ID }) };
const receipt = {
  moved: 2,
  to_location_id: TO_ROOM_ID,
  dest_item_id: null,
  transfer_id: TRANSFER_ID,
  replayed: false,
};

function request(
  body: unknown = { quantity: 2, to_location_id: TO_ROOM_ID },
  version = String(MOBILE_API_VERSION),
  requestId: string | null = REQUEST_ID,
): NextRequest {
  return new Request('https://api.procuremate.ai/api/mobile/inventory/item/transfer', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'capacitor://localhost',
      'X-ProcureMate-Mobile-Version': version,
      ...(requestId === null ? {} : { 'X-Client-Request-Id': requestId }),
    },
    body: JSON.stringify(body),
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
  mocks.requireUnlockedWorkspace.mockResolvedValue(null);
  mocks.createClient.mockResolvedValue(client);
  mocks.hasCapability.mockResolvedValue(true);
  mocks.executeInventoryTransfer.mockResolvedValue(receipt);
});

describe('POST /api/mobile/inventory/[id]/transfer', () => {
  it('orders bearer auth, version, rate, billing, and capability guards before mutation', async () => {
    mocks.getSession.mockResolvedValueOnce(null);
    expect((await POST(request(), context)).status).toBe(401);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();

    expect((await POST(request({}, '0'), context)).status).toBe(409);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();

    mocks.checkRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect((await POST(request(), context)).status).toBe(429);
    expect(mocks.requireUnlockedWorkspace).not.toHaveBeenCalled();

    mocks.requireUnlockedWorkspace.mockResolvedValueOnce(new Response(null, { status: 402 }));
    expect((await POST(request(), context)).status).toBe(402);
    expect(mocks.createClient).not.toHaveBeenCalled();

    mocks.hasCapability.mockResolvedValueOnce(false);
    expect((await POST(request(), context)).status).toBe(403);
    expect(mocks.executeInventoryTransfer).not.toHaveBeenCalled();
  });

  it('allows a capability-granted staff member and uses only session-scoped identity', async () => {
    const response = await POST(
      request({
        quantity: 2,
        to_location_id: TO_ROOM_ID,
        organization_id: 'attacker-org',
        user_id: 'attacker-user',
      }),
      context,
    );

    expect(response.status).toBe(422);
    expect(mocks.executeInventoryTransfer).not.toHaveBeenCalled();

    const allowed = await POST(request(), context);
    expect(allowed.status).toBe(200);
    expect(mocks.hasCapability).toHaveBeenCalledWith(client, 'user-1', 'inventory.adjust');
    expect(mocks.executeInventoryTransfer).toHaveBeenCalledWith(client, {
      fromItemId: FROM_ITEM_ID,
      quantity: 2,
      toRoomId: TO_ROOM_ID,
      requestId: REQUEST_ID,
    });
    await expect(allowed.json()).resolves.toEqual({ ok: true, data: receipt });
  });

  it.each([
    [{ quantity: 0, to_location_id: TO_ROOM_ID }, context],
    [{ quantity: 2_147_483_648, to_location_id: TO_ROOM_ID }, context],
    [{ quantity: 1, to_location_id: 'not-a-room' }, context],
    [{ quantity: 1, to_location_id: TO_ROOM_ID }, { params: Promise.resolve({ id: 'bad' }) }],
  ])('rejects invalid identifiers and quantities without mutation', async (body, routeContext) => {
    expect((await POST(request(body), routeContext)).status).toBe(422);
    expect(mocks.executeInventoryTransfer).not.toHaveBeenCalled();
  });

  it.each([
    ['forbidden: source item not found in org', 403, 'forbidden'],
    ['invalid: only 1 on hand to move', 422, 'invalid'],
    ['conflict: destination unavailable, please retry', 409, 'conflict'],
  ])('maps tenant, stale-quantity, and conflict command errors', async (message, status, code) => {
    mocks.executeInventoryTransfer.mockRejectedValueOnce(new TransferCommandError(message));
    const response = await POST(request(), context);
    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toMatchObject({ ok: false, error: { code } });
  });

  // Replay protection is no longer this route's job — it belongs to the same
  // transaction as the move (`apply_transfer_idempotent`). What the route still
  // owns is refusing to move stock it cannot deduplicate, and handing the key
  // down intact.
  it('refuses to move stock when the caller does not name its request', async () => {
    const response = await POST(request(undefined, String(MOBILE_API_VERSION), null), context);

    expect(response.status).toBe(400);
    expect(mocks.executeInventoryTransfer).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'request_id_required' },
    });
  });

  it('passes the client request id through to the command as the replay key', async () => {
    const response = await POST(request(), context);

    expect(response.status).toBe(200);
    expect(mocks.executeInventoryTransfer).toHaveBeenCalledWith(client, {
      fromItemId: FROM_ITEM_ID,
      quantity: 2,
      toRoomId: TO_ROOM_ID,
      requestId: REQUEST_ID,
    });
  });

  it('reports a replayed move as success so a retried queue flush settles', async () => {
    mocks.executeInventoryTransfer.mockResolvedValueOnce({ ...receipt, replayed: true });
    const response = await POST(request(), context);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: { ...receipt, replayed: true },
    });
  });
});
