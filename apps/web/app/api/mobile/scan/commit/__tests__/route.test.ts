import type { NextRequest } from 'next/server';
import type * as ScanCommitModule from '@/lib/inventory/scan-commit-command';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';

const mocks = vi.hoisted(() => ({
  checkRateLimit: vi.fn(),
  commitScanCount: vi.fn(),
  createClient: vi.fn(),
  getSession: vi.fn(),
  hasCapability: vi.fn(),
  requireUnlockedWorkspace: vi.fn(),
}));
const limiter = vi.hoisted(() => ({}));
const client = vi.hoisted(() => ({ from: vi.fn(), rpc: vi.fn() }));
const capabilities = vi.hoisted(() => ({ atomic_scan_commit: true }));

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
vi.mock('@/lib/mobile/bootstrap', () => ({ MOBILE_SERVER_CAPABILITIES: capabilities }));
vi.mock('@/lib/inventory/scan-commit-command', async () => {
  const actual = await vi.importActual<typeof ScanCommitModule>(
    '@/lib/inventory/scan-commit-command',
  );
  return { ...actual, commitScanCount: mocks.commitScanCount };
});

import { ScanCommitError } from '@/lib/inventory/scan-commit-command';
import { POST } from '../route';

const ROOM_ID = '11111111-1111-4111-8111-111111111111';
const ITEM_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_ITEM_ID = '55555555-5555-4555-8555-555555555555';
const REQUEST_ID = 'capture-key-1:commit';
const receipt = {
  commit_id: '33333333-3333-4333-8333-333333333333',
  room_id: ROOM_ID,
  line_count: 1,
  applied: [
    {
      inventory_item_id: ITEM_ID,
      change_id: '44444444-4444-4444-8444-444444444444',
      previous_quantity: 5,
      counted_quantity: 3,
    },
  ],
  replayed: false,
};

function request(
  body: unknown = {
    room_id: ROOM_ID,
    lines: [{ inventory_item_id: ITEM_ID, counted_quantity: 3 }],
  },
  version = String(MOBILE_API_VERSION),
  requestId: string | null = REQUEST_ID,
): NextRequest {
  return new Request('https://api.procuremate.ai/api/mobile/scan/commit', {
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
  capabilities.atomic_scan_commit = true;
  mocks.getSession.mockResolvedValue({
    userId: 'user-1',
    organizationId: 'org-1',
    role: 'staff',
  });
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.requireUnlockedWorkspace.mockResolvedValue(null);
  mocks.createClient.mockResolvedValue(client);
  mocks.hasCapability.mockResolvedValue(true);
  mocks.commitScanCount.mockResolvedValue(receipt);
});

describe('POST /api/mobile/scan/commit', () => {
  it('orders bearer auth, version, rate, capability, billing, and permission guards before writing', async () => {
    mocks.getSession.mockResolvedValueOnce(null);
    expect((await POST(request())).status).toBe(401);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();

    expect((await POST(request(undefined, '0'))).status).toBe(409);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();

    mocks.checkRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect((await POST(request())).status).toBe(429);

    capabilities.atomic_scan_commit = false;
    expect((await POST(request())).status).toBe(403);
    expect(mocks.requireUnlockedWorkspace).not.toHaveBeenCalled();
    capabilities.atomic_scan_commit = true;

    mocks.requireUnlockedWorkspace.mockResolvedValueOnce(new Response(null, { status: 402 }));
    expect((await POST(request())).status).toBe(402);

    mocks.hasCapability.mockResolvedValueOnce(false);
    expect((await POST(request())).status).toBe(403);
    expect(mocks.commitScanCount).not.toHaveBeenCalled();
  });

  it('commits a confirmed count and returns what changed', async () => {
    const response = await POST(request());

    expect(response.status).toBe(200);
    expect(mocks.hasCapability).toHaveBeenCalledWith(client, 'user-1', 'inventory.adjust');
    expect(mocks.commitScanCount).toHaveBeenCalledWith(client, {
      roomId: ROOM_ID,
      lines: [{ inventory_item_id: ITEM_ID, counted_quantity: 3 }],
      requestId: REQUEST_ID,
    });
    await expect(response.json()).resolves.toEqual({ ok: true, data: receipt });
  });

  // PM-418: codes read off the label ride along and are silently attached to
  // the confirmed product AFTER the count commits — through the same
  // org-scoped client, never affecting the receipt.
  it('captures label codes onto the confirmed product after committing', async () => {
    client.from.mockImplementation((table: string) => ({
      select: () => ({
        in: () =>
          Promise.resolve(
            table === 'inventory_items'
              ? { data: [{ id: ITEM_ID, canonical_item_id: 'canonical-1' }], error: null }
              : { data: [], error: null },
          ),
      }),
    }));
    client.rpc.mockResolvedValue({ data: 'id-1', error: null });

    const response = await POST(
      request({
        room_id: ROOM_ID,
        lines: [{ inventory_item_id: ITEM_ID, counted_quantity: 3, codes: ['012345678905'] }],
      }),
    );

    expect(response.status).toBe(200);
    expect(client.rpc).toHaveBeenCalledWith('upsert_item_identifier', {
      p_canonical_item: 'canonical-1',
      p_identifier_type: 'upc',
      p_raw_value: '012345678905',
      p_source: 'scan',
    });
  });

  it('drops malformed codes instead of failing the count', async () => {
    const response = await POST(
      request({
        room_id: ROOM_ID,
        lines: [
          {
            inventory_item_id: ITEM_ID,
            counted_quantity: 3,
            codes: ['x'.repeat(300)],
          },
        ],
      }),
    );

    expect(response.status).toBe(200);
    expect(mocks.commitScanCount).toHaveBeenCalledWith(client, {
      roomId: ROOM_ID,
      lines: [{ inventory_item_id: ITEM_ID, counted_quantity: 3 }],
      requestId: REQUEST_ID,
    });
  });

  it('never fails the count when identifier capture blows up', async () => {
    client.from.mockImplementation(() => {
      throw new Error('identifiers unavailable');
    });

    const response = await POST(
      request({
        room_id: ROOM_ID,
        lines: [{ inventory_item_id: ITEM_ID, counted_quantity: 3, codes: ['012345678905'] }],
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, data: receipt });
  });

  // Zero is a real count: the shelf is empty and someone confirmed it.
  it('accepts a confirmed count of zero', async () => {
    const response = await POST(
      request({ room_id: ROOM_ID, lines: [{ inventory_item_id: ITEM_ID, counted_quantity: 0 }] }),
    );
    expect(response.status).toBe(200);
  });

  it('refuses to write a count when the caller does not name its request', async () => {
    const response = await POST(request(undefined, String(MOBILE_API_VERSION), null));

    expect(response.status).toBe(400);
    expect(mocks.commitScanCount).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'request_id_required' },
    });
  });

  it.each([
    ['no lines', { room_id: ROOM_ID, lines: [] }],
    [
      'a negative count',
      { room_id: ROOM_ID, lines: [{ inventory_item_id: ITEM_ID, counted_quantity: -1 }] },
    ],
    [
      'a fractional count',
      { room_id: ROOM_ID, lines: [{ inventory_item_id: ITEM_ID, counted_quantity: 2.5 }] },
    ],
    [
      'a bad room',
      { room_id: 'nope', lines: [{ inventory_item_id: ITEM_ID, counted_quantity: 1 }] },
    ],
    [
      'an unknown field',
      {
        room_id: ROOM_ID,
        lines: [{ inventory_item_id: ITEM_ID, counted_quantity: 1 }],
        organization_id: 'attacker-org',
      },
    ],
  ])('rejects %s without writing', async (_label, body) => {
    expect((await POST(request(body))).status).toBe(422);
    expect(mocks.commitScanCount).not.toHaveBeenCalled();
  });

  // Two lines for one row are contradictory instructions; the RPC would apply
  // whichever it saw last, so the payload is refused instead.
  it('rejects the same item counted twice', async () => {
    const response = await POST(
      request({
        room_id: ROOM_ID,
        lines: [
          { inventory_item_id: ITEM_ID, counted_quantity: 3 },
          { inventory_item_id: ITEM_ID, counted_quantity: 4 },
        ],
      }),
    );
    expect(response.status).toBe(422);
    expect(mocks.commitScanCount).not.toHaveBeenCalled();
  });

  it('allows distinct items in one commit', async () => {
    const response = await POST(
      request({
        room_id: ROOM_ID,
        lines: [
          { inventory_item_id: ITEM_ID, counted_quantity: 3 },
          { inventory_item_id: OTHER_ITEM_ID, counted_quantity: 4 },
        ],
      }),
    );
    expect(response.status).toBe(200);
  });

  it.each([
    ['forbidden: capability', 403, 'forbidden'],
    ['not found: inventory item', 404, 'not_found'],
    ['invalid: counted_quantity must be a whole number', 422, 'invalid'],
    ['conflict: command in flight, please retry', 409, 'conflict'],
  ])('maps RPC refusals onto the shared envelope', async (message, status, code) => {
    mocks.commitScanCount.mockRejectedValueOnce(new ScanCommitError(message));
    const response = await POST(request());
    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toMatchObject({ ok: false, error: { code } });
  });

  it('reports a replayed commit as success so a retried save settles', async () => {
    mocks.commitScanCount.mockResolvedValueOnce({ ...receipt, replayed: true });
    const response = await POST(request());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: { ...receipt, replayed: true },
    });
  });
});
