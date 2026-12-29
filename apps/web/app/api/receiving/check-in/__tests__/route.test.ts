import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  createClient: vi.fn(),
  checkRateLimit: vi.fn(),
  requireUnlockedWorkspace: vi.fn(),
  stockDelivery: vi.fn(),
}));
const limiter = vi.hoisted(() => ({}));
const client = vi.hoisted(() => ({ from: vi.fn(), rpc: vi.fn() }));

vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: limiter },
}));
vi.mock('@/lib/billing/guard', () => ({
  requireUnlockedWorkspace: mocks.requireUnlockedWorkspace,
}));
vi.mock('@/lib/receiving/stock-delivery-load', () => ({
  stockDelivery: mocks.stockDelivery,
}));

import { POST } from '../route';

const REC = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ITEM = '11111111-1111-4111-8111-111111111111';

function request(body: unknown, origin?: string): NextRequest {
  return new Request('http://test/api/receiving/check-in', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      host: 'test',
      ...(origin ? { origin } : {}),
    },
    body: JSON.stringify(body),
  }) as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSession.mockResolvedValue({
    userId: 'user-1',
    organizationId: 'org-1',
    vertical: 'homeless_shelter',
    role: 'manager',
  });
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.requireUnlockedWorkspace.mockResolvedValue(null);
  mocks.createClient.mockResolvedValue(client);
  mocks.stockDelivery.mockResolvedValue({
    unmatched: [],
    linesApplied: 1,
    receivedMatched: 1,
    pricedLines: [],
  });
});

describe('POST /api/receiving/check-in', () => {
  it('rejects a cross-origin browser write before auth or stocking', async () => {
    const response = await POST(request({ lines: [] }, 'https://attacker.example'));

    expect(response.status).toBe(403);
    expect(mocks.getSession).not.toHaveBeenCalled();
    expect(mocks.stockDelivery).not.toHaveBeenCalled();
  });

  it('short-circuits auth, rate, billing, and staff in order', async () => {
    mocks.getSession.mockResolvedValueOnce(null);
    expect((await POST(request({ lines: [] }))).status).toBe(401);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();

    mocks.checkRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect((await POST(request({ lines: [] }))).status).toBe(429);
    expect(mocks.requireUnlockedWorkspace).not.toHaveBeenCalled();

    mocks.checkRateLimit.mockResolvedValue(null);
    mocks.requireUnlockedWorkspace.mockResolvedValueOnce(new Response(null, { status: 402 }));
    expect((await POST(request({ lines: [] }))).status).toBe(402);
    expect(mocks.stockDelivery).not.toHaveBeenCalled();

    mocks.requireUnlockedWorkspace.mockResolvedValue(null);
    mocks.getSession.mockResolvedValueOnce({
      userId: 'staff-1',
      organizationId: 'org-1',
      vertical: 'homeless_shelter',
      role: 'staff',
    });
    expect((await POST(request({ lines: [] }))).status).toBe(403);
    expect(mocks.stockDelivery).not.toHaveBeenCalled();
  });

  it.each([
    { lines: [] },
    {
      lines: [
        {
          mode: 'existing',
          recommendation_id: 'not-a-uuid',
          inventory_item_id: ITEM,
          quantity: 1,
        },
      ],
    },
    { lines: [{ mode: 'existing', inventory_item_id: ITEM, quantity: 0 }] },
  ])('rejects invalid bodies before stocking', async (body) => {
    expect((await POST(request(body))).status).toBe(422);
    expect(mocks.stockDelivery).not.toHaveBeenCalled();
  });

  it('maps malformed JSON to 400 before creating a database client', async () => {
    const malformed = new Request('http://test/api/receiving/check-in', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', host: 'test' },
      body: '{',
    }) as NextRequest;

    expect((await POST(malformed)).status).toBe(400);
    expect(mocks.createClient).not.toHaveBeenCalled();
    expect(mocks.stockDelivery).not.toHaveBeenCalled();
  });

  it('forwards the exact recommendation and reviewed quantity to the shared engine', async () => {
    const response = await POST(
      request({
        lines: [
          {
            mode: 'existing',
            recommendation_id: REC,
            inventory_item_id: ITEM,
            quantity: 7,
          },
        ],
      }),
    );

    expect(response.status).toBe(200);
    expect(mocks.stockDelivery).toHaveBeenCalledWith(client, {
      organizationId: 'org-1',
      vertical: 'homeless_shelter',
      lines: [
        {
          mode: 'existing',
          recommendation_id: REC,
          inventory_item_id: ITEM,
          quantity: 7,
          unit_price: null,
        },
      ],
      proof: { kind: 'user_confirmed', ref_id: null },
      invoiceId: null,
      stageAllInReceiving: true,
    });
  });

  it('preserves the unmatched HTTP-400 success envelope', async () => {
    mocks.stockDelivery.mockResolvedValueOnce({
      unmatched: ['Mystery item'],
      linesApplied: 0,
      receivedMatched: 0,
      pricedLines: [],
    });

    const response = await POST(
      request({ lines: [{ mode: 'new', display_name: 'Mystery item', quantity: 2 }] }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: { unmatched: ['Mystery item'], lines_applied: 0 },
    });
  });

  it('returns applied and matched counts on success', async () => {
    const response = await POST(
      request({ lines: [{ mode: 'existing', inventory_item_id: ITEM, quantity: 2 }] }),
    );

    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: { lines_applied: 1, received_matched: 1 },
    });
  });

  it('maps controlled recommendation conflicts without leaking internals', async () => {
    mocks.stockDelivery.mockRejectedValueOnce(
      new Error('conflict: selected delivery is no longer awaiting receipt'),
    );

    const response = await POST(
      request({
        lines: [
          {
            mode: 'existing',
            recommendation_id: REC,
            inventory_item_id: ITEM,
            quantity: 2,
          },
        ],
      }),
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'conflict' },
    });
  });

  it('sanitizes an unexpected engine error', async () => {
    mocks.stockDelivery.mockRejectedValueOnce(new Error('database internals'));

    const response = await POST(
      request({ lines: [{ mode: 'existing', inventory_item_id: ITEM, quantity: 2 }] }),
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'internal', message: 'Something went wrong on our end. Please try again.' },
    });
  });
});
