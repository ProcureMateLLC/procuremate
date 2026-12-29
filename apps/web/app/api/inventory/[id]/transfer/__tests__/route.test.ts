import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const getSession = vi.fn();
const checkRateLimit = vi.fn();
const requireUnlockedWorkspace = vi.fn();
const rpc = vi.fn();

vi.mock('@/lib/auth/session', () => ({ getSession: () => getSession() }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: (...args: unknown[]) => checkRateLimit(...args),
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/billing/guard', () => ({
  requireUnlockedWorkspace: () => requireUnlockedWorkspace(),
}));
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve({ rpc }),
}));

import { POST } from '../route';

const ITEM_ID = '11111111-1111-4111-8111-111111111111';
const ROOM_ID = '22222222-2222-4222-8222-222222222222';
const params = { params: Promise.resolve({ id: ITEM_ID }) };

function request(
  body: unknown = { quantity: 2, to_location_id: ROOM_ID },
  origin?: string,
): NextRequest {
  return new Request('http://test/api/inventory/item/transfer', {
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
  getSession.mockResolvedValue({ userId: 'user-1', organizationId: 'org-1' });
  checkRateLimit.mockResolvedValue(null);
  requireUnlockedWorkspace.mockResolvedValue(null);
  rpc.mockResolvedValue({
    data: { moved: 2, to_item_id: 'dest-item', transfer_id: 'transfer-1' },
    error: null,
  });
});

describe('POST /api/inventory/[id]/transfer', () => {
  it('rejects a cross-origin browser write before auth or RPC work', async () => {
    const response = await POST(
      request({ quantity: 2, to_location_id: ROOM_ID }, 'https://attacker.example'),
      params,
    );

    expect(response.status).toBe(403);
    expect(getSession).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  it('returns 401 before rate, billing, or RPC work', async () => {
    getSession.mockResolvedValue(null);
    const response = await POST(request(), params);
    expect(response.status).toBe(401);
    expect(checkRateLimit).not.toHaveBeenCalled();
    expect(requireUnlockedWorkspace).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  it('preserves rate and billing short circuits', async () => {
    checkRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect((await POST(request(), params)).status).toBe(429);
    expect(requireUnlockedWorkspace).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();

    checkRateLimit.mockResolvedValueOnce(null);
    requireUnlockedWorkspace.mockResolvedValueOnce(new Response(null, { status: 402 }));
    expect((await POST(request(), params)).status).toBe(402);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('validates UUIDs before parsing or RPC work', async () => {
    const json = vi.fn();
    const body = { headers: new Headers(), json } as unknown as NextRequest;
    const response = await POST(body, { params: Promise.resolve({ id: 'not-a-uuid' }) });
    expect(response.status).toBe(404);
    expect(json).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  it.each([
    [{ quantity: 0, to_location_id: ROOM_ID }, 422],
    [{ quantity: -1, to_location_id: ROOM_ID }, 422],
    [{ quantity: 2_147_483_648, to_location_id: ROOM_ID }, 422],
    [{ quantity: 1.5, to_location_id: ROOM_ID }, 422],
    [{ quantity: 1, to_location_id: 'bad-room' }, 422],
  ])('rejects an invalid transfer payload', async (body, status) => {
    const response = await POST(request(body), params);
    expect(response.status).toBe(status);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('maps malformed JSON to 400 without RPC work', async () => {
    const malformed = {
      headers: new Headers(),
      json: () => Promise.reject(new SyntaxError('bad json')),
    } as unknown as NextRequest;
    const response = await POST(malformed, params);
    expect(response.status).toBe(400);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('calls apply_transfer once and returns its complete envelope', async () => {
    const response = await POST(request(), params);
    expect(rpc).toHaveBeenCalledWith('apply_transfer', {
      p_from_item: ITEM_ID,
      p_to_room_id: ROOM_ID,
      p_quantity: 2,
      p_source: 'manual',
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: {
        moved: 2,
        to_location_id: ROOM_ID,
        dest_item_id: 'dest-item',
        transfer_id: 'transfer-1',
        // The web board sends no request key, so its move is never a replay.
        replayed: false,
      },
    });
  });

  it.each([
    ['forbidden: inventory.adjust required', 403, 'forbidden'],
    ['not found: destination room', 404, 'not_found'],
    ['invalid: not enough on hand to move', 422, 'invalid'],
  ])('maps supported RPC error %s', async (message, status, code) => {
    rpc.mockResolvedValue({ data: null, error: { message } });
    const response = await POST(request(), params);
    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toMatchObject({ ok: false, error: { code } });
  });

  it('keeps unexpected RPC failures generic and returns 500', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'connection reset' } });
    const response = await POST(request(), params);
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'internal' },
    });
  });
});
