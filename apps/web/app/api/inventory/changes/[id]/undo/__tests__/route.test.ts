import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';

const { getSessionMock, createClientMock, rpcMock } = vi.hoisted(() => ({
  getSessionMock: vi.fn(),
  createClientMock: vi.fn(),
  rpcMock: vi.fn(),
}));

vi.mock('@/lib/auth/session', () => ({ getSession: getSessionMock }));
vi.mock('@/lib/supabase/server', () => ({ createClient: createClientMock }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: vi.fn().mockResolvedValue(null),
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/billing/guard', () => ({
  requireUnlockedWorkspace: vi.fn().mockResolvedValue(null),
}));

import { POST } from '../route';

const CHANGE_ID = '33333333-3333-4333-8333-333333333333';
const CORRECTION_ID = '44444444-4444-4444-8444-444444444444';
const params = { params: Promise.resolve({ id: CHANGE_ID }) };

function request(origin?: string) {
  return new Request(`http://test/api/inventory/changes/${CHANGE_ID}/undo`, {
    method: 'POST',
    headers: { host: 'test', ...(origin ? { origin } : {}) },
  }) as unknown as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  getSessionMock.mockResolvedValue({ userId: 'user-1', organizationId: 'org-1' });
  rpcMock.mockResolvedValue({ data: CORRECTION_ID, error: null });
  createClientMock.mockResolvedValue({ rpc: rpcMock });
});

describe('POST /api/inventory/changes/[id]/undo', () => {
  it('rejects cross-origin requests before touching the database', async () => {
    const res = await POST(request('https://evil.example'), params);
    expect(res.status).toBe(403);
    expect(createClientMock).not.toHaveBeenCalled();
  });

  it('requires a session', async () => {
    getSessionMock.mockResolvedValue(null);
    const res = await POST(request(), params);
    expect(res.status).toBe(401);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('404s a non-uuid id without calling the RPC', async () => {
    const res = await POST(request(), {
      params: Promise.resolve({ id: 'not-a-change' }),
    });
    expect(res.status).toBe(404);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('reverses through the RPC and returns the correction id', async () => {
    const res = await POST(request(), params);
    expect(res.status).toBe(200);
    expect(rpcMock).toHaveBeenCalledWith('undo_inventory_change', { p_change: CHANGE_ID });
    const body = (await res.json()) as { ok: boolean; data: { correction_change_id: string } };
    expect(body.ok).toBe(true);
    expect(body.data.correction_change_id).toBe(CORRECTION_ID);
  });

  it('maps a second undo of the same change to 409, not a server crash', async () => {
    rpcMock.mockResolvedValue({
      data: null,
      error: { message: 'conflict: change already undone' },
    });
    const res = await POST(request(), params);
    expect(res.status).toBe(409);
    const body = (await res.json()) as { ok: boolean; error: { message: string } };
    expect(body.error.message).toMatch(/already undone/i);
  });

  it('maps an out-of-org change to 404', async () => {
    rpcMock.mockResolvedValue({
      data: null,
      error: { message: `not found: change ${CHANGE_ID} does not exist in this organization` },
    });
    const res = await POST(request(), params);
    expect(res.status).toBe(404);
  });
});
