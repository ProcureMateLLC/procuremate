import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

const getSession = vi.fn();
const requireUnlockedWorkspace = vi.fn();
const applyInventoryChange = vi.fn();
const checkRateLimit = vi.fn();

vi.mock('@/lib/auth/session', () => ({ getSession: () => getSession() }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: (...args: unknown[]) => checkRateLimit(...args),
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/billing/guard', () => ({
  requireUnlockedWorkspace: () => requireUnlockedWorkspace(),
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: () => Promise.resolve({}) }));
vi.mock('@/lib/inventory/writes', () => ({
  applyInventoryChange: (...a: unknown[]) => applyInventoryChange(...a),
}));

import { POST } from '../route';

function req(body: unknown = { delta: 1, source: 'manual' }) {
  return { json: () => Promise.resolve(body) } as unknown as NextRequest;
}
const params = { params: Promise.resolve({ id: '11111111-1111-4111-8111-111111111111' }) };

beforeEach(() => {
  vi.clearAllMocks();
  getSession.mockResolvedValue({ userId: 'u-1', organizationId: 'o-1', role: 'owner' });
  requireUnlockedWorkspace.mockResolvedValue(null);
  checkRateLimit.mockResolvedValue(null);
  applyInventoryChange.mockResolvedValue('chg-1');
});

describe('POST /api/inventory/[id]/adjust', () => {
  it('returns 401 before rate, billing, or mutation work', async () => {
    getSession.mockResolvedValue(null);
    const res = await POST(req(), params);
    expect(res.status).toBe(401);
    expect(checkRateLimit).not.toHaveBeenCalled();
    expect(requireUnlockedWorkspace).not.toHaveBeenCalled();
    expect(applyInventoryChange).not.toHaveBeenCalled();
  });

  it('short-circuits with a rate response before billing or mutation work', async () => {
    checkRateLimit.mockResolvedValue(new Response(null, { status: 429 }));
    const res = await POST(req(), params);
    expect(res.status).toBe(429);
    expect(requireUnlockedWorkspace).not.toHaveBeenCalled();
    expect(applyInventoryChange).not.toHaveBeenCalled();
  });

  it('short-circuits with the guard 402 when the workspace is locked', async () => {
    requireUnlockedWorkspace.mockResolvedValue(
      new Response(JSON.stringify({ ok: false }), { status: 402 }),
    );
    const res = await POST(req(), params);
    expect(res.status).toBe(402);
    expect(applyInventoryChange).not.toHaveBeenCalled(); // never mutated
  });

  it('proceeds to apply the change when the workspace is unlocked', async () => {
    const res = await POST(req(), params);
    expect(res.status).toBe(200);
    expect(applyInventoryChange).toHaveBeenCalledWith(
      {},
      {
        itemId: '11111111-1111-4111-8111-111111111111',
        delta: 1,
        source: 'manual',
        proof: { kind: 'user_stated' },
      },
    );
    await expect(res.json()).resolves.toEqual({ ok: true, data: { change_id: 'chg-1' } });
  });

  it('rejects a non-uuid id without parsing or mutation work', async () => {
    const json = vi.fn();
    const body = { json } as unknown as NextRequest;
    const res = await POST(body, { params: Promise.resolve({ id: 'not-a-uuid' }) });
    expect(res.status).toBe(404);
    expect(json).not.toHaveBeenCalled();
    expect(applyInventoryChange).not.toHaveBeenCalled();
  });

  it.each([0, 2_147_483_648, -2_147_483_649, 1.5])(
    'rejects invalid or unsafe int4 delta %s',
    async (delta) => {
      const res = await POST(req({ delta, source: 'manual' }), params);
      expect(res.status).toBe(422);
      expect(applyInventoryChange).not.toHaveBeenCalled();
    },
  );

  it('passes a negative delta to the hardened atomic writer', async () => {
    const res = await POST(req({ delta: -1, source: 'manual' }), params);
    expect(res.status).toBe(200);
    expect(applyInventoryChange).toHaveBeenCalledWith(
      {},
      {
        itemId: '11111111-1111-4111-8111-111111111111',
        delta: -1,
        source: 'manual',
        proof: { kind: 'user_stated' },
      },
    );
  });

  it('keeps positive integer overflow generic when PostgreSQL rolls back', async () => {
    applyInventoryChange.mockRejectedValue(new Error('integer out of range'));
    const res = await POST(req({ delta: 1, source: 'manual' }), params);
    expect(res.status).toBe(500);
    await expect(res.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'internal' },
    });
  });

  it('maps malformed JSON to 400 without treating it as an RPC failure', async () => {
    const malformed = {
      json: () => Promise.reject(new SyntaxError('bad json')),
    } as unknown as NextRequest;
    const res = await POST(malformed, params);
    expect(res.status).toBe(400);
    expect(applyInventoryChange).not.toHaveBeenCalled();
  });

  it.each([
    ['forbidden: inventory.adjust required', 403, 'forbidden'],
    ['not found: inventory item', 404, 'not_found'],
    ['invalid: resulting quantity out of range', 422, 'invalid'],
  ])('maps supported RPC error %s', async (message, status, code) => {
    applyInventoryChange.mockRejectedValue(new Error(message));
    const res = await POST(req(), params);
    expect(res.status).toBe(status);
    await expect(res.json()).resolves.toMatchObject({ ok: false, error: { code } });
  });

  it('keeps an unexpected writer failure generic and returns 500', async () => {
    applyInventoryChange.mockRejectedValue(new Error('connection reset'));
    const res = await POST(req(), params);
    expect(res.status).toBe(500);
    await expect(res.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'internal' },
    });
  });
});
