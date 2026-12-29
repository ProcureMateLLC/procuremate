import type { NextRequest } from 'next/server';
import type * as CheckInModule from '@/lib/receiving/mobile-check-in';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';

const mocks = vi.hoisted(() => ({
  checkInDelivery: vi.fn(),
  checkRateLimit: vi.fn(),
  createClient: vi.fn(),
  getSession: vi.fn(),
  requireUnlockedWorkspace: vi.fn(),
}));
const limiter = vi.hoisted(() => ({}));
const client = vi.hoisted(() => ({ from: vi.fn(), rpc: vi.fn() }));
const capabilities = vi.hoisted(() => ({ atomic_receiving: true }));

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
vi.mock('@/lib/mobile/bootstrap', () => ({ MOBILE_SERVER_CAPABILITIES: capabilities }));
vi.mock('@/lib/receiving/mobile-check-in', async () => {
  const actual = await vi.importActual<typeof CheckInModule>('@/lib/receiving/mobile-check-in');
  return { ...actual, checkInDelivery: mocks.checkInDelivery };
});

import { MobileCheckInError } from '@/lib/receiving/mobile-check-in';
import { POST } from '../route';

const ITEM_ID = '11111111-1111-4111-8111-111111111111';
const REQUEST_ID = 'checkin-abc';
const receipt = { lines_applied: 1, received_matched: 1 };
const validLines = [{ mode: 'existing', inventory_item_id: ITEM_ID, quantity: 12 }];

function request(
  body: unknown = { lines: validLines },
  version = String(MOBILE_API_VERSION),
  requestId: string | null = REQUEST_ID,
): NextRequest {
  return new Request('https://api.procuremate.ai/api/mobile/receiving/check-in', {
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
  capabilities.atomic_receiving = true;
  mocks.getSession.mockResolvedValue({
    userId: 'user-1',
    organizationId: 'org-1',
    role: 'manager',
    vertical: 'homeless_shelter',
  });
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.requireUnlockedWorkspace.mockResolvedValue(null);
  mocks.createClient.mockResolvedValue(client);
  mocks.checkInDelivery.mockResolvedValue(receipt);
});

describe('POST /api/mobile/receiving/check-in', () => {
  it('orders auth, version, rate, capability, billing, and role guards before writing', async () => {
    mocks.getSession.mockResolvedValueOnce(null);
    expect((await POST(request())).status).toBe(401);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();

    expect((await POST(request(undefined, '0'))).status).toBe(409);

    mocks.checkRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect((await POST(request())).status).toBe(429);

    capabilities.atomic_receiving = false;
    expect((await POST(request())).status).toBe(403);
    expect(mocks.requireUnlockedWorkspace).not.toHaveBeenCalled();
    capabilities.atomic_receiving = true;

    mocks.requireUnlockedWorkspace.mockResolvedValueOnce(new Response(null, { status: 402 }));
    expect((await POST(request())).status).toBe(402);

    expect(mocks.checkInDelivery).not.toHaveBeenCalled();
  });

  // Deliberately the same answer as the web check-in rather than a second rule
  // about who may receive a delivery.
  it('refuses a staff member, matching the web check-in', async () => {
    mocks.getSession.mockResolvedValueOnce({
      userId: 'user-1',
      organizationId: 'org-1',
      role: 'staff',
      vertical: 'homeless_shelter',
    });
    expect((await POST(request())).status).toBe(403);
    expect(mocks.checkInDelivery).not.toHaveBeenCalled();
  });

  it('stocks the delivery through the shared engine using session identity only', async () => {
    const response = await POST(request({ lines: validLines, organization_id: 'attacker-org' }));
    expect(response.status).toBe(422);

    const allowed = await POST(request());
    expect(allowed.status).toBe(200);
    expect(mocks.checkInDelivery).toHaveBeenCalledWith(client, {
      organizationId: 'org-1',
      vertical: 'homeless_shelter',
      lines: validLines,
      requestId: REQUEST_ID,
    });
    await expect(allowed.json()).resolves.toEqual({ ok: true, data: receipt });
  });

  it('refuses to stock a pallet when the caller does not name its request', async () => {
    const response = await POST(request(undefined, String(MOBILE_API_VERSION), null));
    expect(response.status).toBe(400);
    expect(mocks.checkInDelivery).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'request_id_required' },
    });
  });

  it.each([
    ['no lines', { lines: [] }],
    ['a zero quantity', { lines: [{ mode: 'existing', inventory_item_id: ITEM_ID, quantity: 0 }] }],
    [
      'a fractional quantity',
      { lines: [{ mode: 'existing', inventory_item_id: ITEM_ID, quantity: 1.5 }] },
    ],
    ['an unknown mode', { lines: [{ mode: 'teleport', quantity: 1 }] }],
    ['a blank new-product name', { lines: [{ mode: 'new', display_name: '  ', quantity: 1 }] }],
  ])('rejects %s without writing', async (_label, body) => {
    expect((await POST(request(body))).status).toBe(422);
    expect(mocks.checkInDelivery).not.toHaveBeenCalled();
  });

  // A half-applied pallet is something a person must look at. The route says so
  // rather than inviting a retry that would stock the applied part twice.
  it('turns an in-flight claim into actionable copy, not a retry prompt', async () => {
    mocks.checkInDelivery.mockRejectedValueOnce(
      new MobileCheckInError('conflict', 'conflict: command in flight, please retry'),
    );
    const response = await POST(request());

    expect(response.status).toBe(409);
    const body = (await response.json()) as { ok: false; error: { message: string } };
    expect(body.ok).toBe(false);
    expect(body.error.message).toContain('Open Receiving');
  });
});
