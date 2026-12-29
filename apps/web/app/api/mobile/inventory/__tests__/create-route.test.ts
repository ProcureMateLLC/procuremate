import type { NextRequest } from 'next/server';
import type * as ItemCreateModule from '@/lib/inventory/mobile-item-create';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';
import {
  SessionUnavailableError,
  SESSION_UNAVAILABLE_MESSAGE,
} from '@/lib/auth/session-unavailable';

const mocks = vi.hoisted(() => ({
  checkRateLimit: vi.fn(),
  createClient: vi.fn(),
  createItemsInRoom: vi.fn(),
  createServiceRoleClient: vi.fn(),
  getSession: vi.fn(),
  hasCapability: vi.fn(),
  requireUnlockedWorkspace: vi.fn(),
}));
const limiter = vi.hoisted(() => ({}));
const client = vi.hoisted(() => ({ from: vi.fn(), rpc: vi.fn() }));
const service = vi.hoisted(() => ({ from: vi.fn() }));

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
vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: mocks.createServiceRoleClient,
}));
vi.mock('@/lib/api/idempotency', () => ({
  idempotencyKey: (request: Request) => request.headers.get('x-client-request-id'),
}));
vi.mock('@/lib/mobile/bootstrap', () => ({
  MOBILE_SERVER_CAPABILITIES: { onboarding_capture: true },
}));
vi.mock('@/lib/mobile/inventory-load', () => ({ loadMobileInventory: vi.fn() }));
vi.mock('@/lib/inventory/mobile-item-create', async () => {
  const actual = await vi.importActual<typeof ItemCreateModule>(
    '@/lib/inventory/mobile-item-create',
  );
  return { ...actual, createItemsInRoom: mocks.createItemsInRoom };
});

import { MobileItemCreateError } from '@/lib/inventory/mobile-item-create';
import { POST } from '../route';

const ROOM_ID = '11111111-1111-4111-8111-111111111111';
const ITEM_ID = '22222222-2222-4222-8222-222222222222';
const REQUEST_ID = '44444444-4444-4444-8444-444444444444';
const receipt = { lines_applied: 1, item_ids: [ITEM_ID] };

function request(
  body: unknown = { room_id: ROOM_ID, lines: [{ display_name: 'Canned soup', quantity: 12 }] },
  version = String(MOBILE_API_VERSION),
  requestId: string | null = REQUEST_ID,
): NextRequest {
  return new Request('https://api.procuremate.ai/api/mobile/inventory', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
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
    vertical: 'nursing_home',
  });
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.requireUnlockedWorkspace.mockResolvedValue(null);
  mocks.createClient.mockResolvedValue(client);
  mocks.createServiceRoleClient.mockReturnValue(service);
  mocks.hasCapability.mockResolvedValue(true);
  mocks.createItemsInRoom.mockResolvedValue(receipt);
});

describe('POST /api/mobile/inventory', () => {
  it.each(['session', 'billing'] as const)(
    'returns a retryable envelope without writing when the %s guard cannot verify sign-in',
    async (guard) => {
      const unavailable = new SessionUnavailableError(new Error('auth transport failed'));
      if (guard === 'session') mocks.getSession.mockRejectedValueOnce(unavailable);
      else mocks.requireUnlockedWorkspace.mockRejectedValueOnce(unavailable);

      const response = await POST(request());

      expect(response.status).toBe(503);
      await expect(response.json()).resolves.toEqual({
        ok: false,
        error: { code: 'session_unavailable', message: SESSION_UNAVAILABLE_MESSAGE },
      });
      expect(mocks.createItemsInRoom).not.toHaveBeenCalled();
      expect(mocks.createServiceRoleClient).not.toHaveBeenCalled();
    },
  );

  it('orders bearer auth, version, rate, capability, and billing guards before mutation', async () => {
    mocks.getSession.mockResolvedValueOnce(null);
    expect((await POST(request())).status).toBe(401);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();

    expect((await POST(request({}, '0'))).status).toBe(409);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();

    mocks.checkRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect((await POST(request())).status).toBe(429);
    expect(mocks.requireUnlockedWorkspace).not.toHaveBeenCalled();

    mocks.requireUnlockedWorkspace.mockResolvedValueOnce(new Response(null, { status: 402 }));
    expect((await POST(request())).status).toBe(402);
    expect(mocks.createClient).not.toHaveBeenCalled();

    mocks.hasCapability.mockResolvedValueOnce(false);
    expect((await POST(request())).status).toBe(403);
    expect(mocks.createItemsInRoom).not.toHaveBeenCalled();
  });

  it('creates through the shared command using only session-scoped identity', async () => {
    const smuggled = await POST(
      request({
        room_id: ROOM_ID,
        lines: [{ display_name: 'Canned soup', quantity: 12 }],
        organization_id: 'attacker-org',
      }),
    );
    expect(smuggled.status).toBe(422);
    expect(mocks.createItemsInRoom).not.toHaveBeenCalled();

    const allowed = await POST(request());
    expect(allowed.status).toBe(200);
    expect(mocks.hasCapability).toHaveBeenCalledWith(client, 'user-1', 'inventory.create');
    expect(mocks.createItemsInRoom).toHaveBeenCalledWith(client, service, {
      organizationId: 'org-1',
      vertical: 'nursing_home',
      roomId: ROOM_ID,
      lines: [{ display_name: 'Canned soup', quantity: 12 }],
      requestId: REQUEST_ID,
    });
    await expect(allowed.json()).resolves.toEqual({ ok: true, data: receipt });
  });

  it.each([
    [{ room_id: 'not-a-room', lines: [{ display_name: 'Soup', quantity: 1 }] }],
    [{ room_id: ROOM_ID, lines: [] }],
    [{ room_id: ROOM_ID, lines: [{ display_name: '', quantity: 1 }] }],
    [{ room_id: ROOM_ID, lines: [{ display_name: 'Soup', quantity: -1 }] }],
    [{ room_id: ROOM_ID, lines: [{ display_name: 'Soup', quantity: 1.5 }] }],
  ])('rejects invalid rooms, empty batches, and bad quantities without mutation', async (body) => {
    expect((await POST(request(body))).status).toBe(422);
    expect(mocks.createItemsInRoom).not.toHaveBeenCalled();
  });

  it('accepts a zero-quantity line: it names the product without stocking it', async () => {
    const response = await POST(
      request({ room_id: ROOM_ID, lines: [{ display_name: 'Mystery box', quantity: 0 }] }),
    );

    expect(response.status).toBe(200);
    expect(mocks.createItemsInRoom).toHaveBeenCalledWith(
      client,
      service,
      expect.objectContaining({ lines: [{ display_name: 'Mystery box', quantity: 0 }] }),
    );
  });

  it('refuses to add items when the caller does not name its request', async () => {
    const response = await POST(request(undefined, String(MOBILE_API_VERSION), null));

    expect(response.status).toBe(400);
    expect(mocks.createItemsInRoom).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'request_id_required' },
    });
  });

  it('maps command errors: tenant refusals to 403, in-flight claims to actionable 409 copy', async () => {
    mocks.createItemsInRoom.mockRejectedValueOnce(
      new MobileItemCreateError('rpc', 'forbidden: room not found in org'),
    );
    const forbidden = await POST(request());
    expect(forbidden.status).toBe(403);
    await expect(forbidden.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'forbidden' },
    });

    mocks.createItemsInRoom.mockRejectedValueOnce(
      new MobileItemCreateError('conflict', 'conflict: command in flight, please retry'),
    );
    const conflicted = await POST(request());
    expect(conflicted.status).toBe(409);
    await expect(conflicted.json()).resolves.toMatchObject({
      ok: false,
      error: {
        code: 'conflict',
        message: 'This add did not finish. Check the room before adding the items again.',
      },
    });
  });

  it('reports a replayed add as success so a retried submit settles', async () => {
    mocks.createItemsInRoom.mockResolvedValueOnce({ lines_applied: 2, item_ids: [ITEM_ID] });
    const response = await POST(request());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: { lines_applied: 2, item_ids: [ITEM_ID] },
    });
  });
});
