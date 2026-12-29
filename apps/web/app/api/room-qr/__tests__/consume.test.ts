vi.mock('@/lib/room-qr/grant-state', () => ({
  isGuestGrantActive: vi.fn().mockResolvedValue(true),
}));
import { describe, it, expect, vi, beforeEach } from 'vitest';

const rpc = vi.fn();
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: () => ({ rpc }) }));
vi.mock('@/lib/rate-limit', () => ({
  rateLimiters: { standard: {} },
  checkRateLimit: vi.fn().mockResolvedValue(null),
}));
vi.mock('@/lib/api/csrf', () => ({ assertSameOrigin: () => null }));
const { loadGuestRoomStock } = vi.hoisted(() => ({
  loadGuestRoomStock: vi.fn().mockResolvedValue([]),
}));
vi.mock('@/lib/room-qr/load', () => ({ loadGuestRoomStock }));

import { signGuestGrant } from '@/lib/room-qr/grant';
import { GRANT_COOKIE } from '@/lib/room-qr/guest-auth';
import { POST, GET } from '../consume/route';
import { isGuestGrantActive } from '@/lib/room-qr/grant-state';

const ITEM = '11111111-1111-4111-8111-111111111111';

function req(body: unknown, grant?: string) {
  return new Request('https://x/api/room-qr/consume', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(grant ? { cookie: `${GRANT_COOKIE}=${grant}` } : {}),
    },
    body: JSON.stringify(body),
  });
}
function getReq(grant?: string) {
  return new Request('https://x/api/room-qr/consume', {
    headers: { ...(grant ? { cookie: `${GRANT_COOKIE}=${grant}` } : {}) },
  });
}

const grant = signGuestGrant({
  tokenHash: 'a'.repeat(64),
  roomId: 'room-A',
  orgId: 'org-A',
  vertical: 'medical_clinic',
  name: 'Jamie',
});

/** Shorthand: the RPC resolves to a service-role result envelope. */
function rpcOk(result: Record<string, unknown>) {
  rpc.mockResolvedValueOnce({ data: result, error: null });
}

beforeEach(() => {
  rpc.mockReset();
  loadGuestRoomStock.mockClear();
  loadGuestRoomStock.mockResolvedValue([]);
});

describe('POST /api/room-qr/consume', () => {
  it('rejects a previously signed grant after its QR is disabled or rotated', async () => {
    vi.mocked(isGuestGrantActive).mockResolvedValueOnce(false);
    const res = await POST(req({ itemId: ITEM, quantity: 1 }, grant) as never);
    expect(res.status).toBe(401);
    expect(rpc).not.toHaveBeenCalled();
    expect(loadGuestRoomStock).not.toHaveBeenCalled();
  });
  it('rejects with no grant', async () => {
    const res = await POST(req({ itemId: ITEM, quantity: 1 }) as never);
    expect(res.status).toBe(401);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('calls room_qr_consume with the grant org/room/submitter and returns what it took', async () => {
    rpcOk({ outcome: 'ok', deducted: 2, remaining: 3, capped: false });
    const res = await POST(req({ itemId: ITEM, quantity: 2 }, grant) as never);
    expect(res.status).toBe(200);
    // The room + submitter are the grant's, never the client's — the whole point of
    // the grant seam. The RPC does the atomic floor; the route never reads on-hand.
    expect(rpc).toHaveBeenCalledWith('room_qr_consume', {
      p_org: 'org-A',
      p_room_id: 'room-A',
      p_item: ITEM,
      p_qty: 2,
      p_submitter: 'Jamie',
    });
    const body = (await res.json()) as { data: { deducted: number; capped: boolean } };
    expect(body.data).toEqual({ deducted: 2, capped: false });
  });

  it('reports the truthful capped amount from the RPC, not the requested one', async () => {
    // Guest asked for 9 but a concurrent take left only 3 — the RPC floored to 3.
    rpcOk({ outcome: 'ok', deducted: 3, remaining: 0, capped: true });
    const res = await POST(req({ itemId: ITEM, quantity: 9 }, grant) as never);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { deducted: number; capped: boolean } };
    expect(body.data).toEqual({ deducted: 3, capped: true });
  });

  it('404s when the RPC says the item is not takeable in this room', async () => {
    rpcOk({ outcome: 'not_takeable' });
    const res = await POST(req({ itemId: ITEM, quantity: 1 }, grant) as never);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('room_qr_item_not_found');
  });

  it('refuses with 400 when the shelf was already empty (deducted 0)', async () => {
    // The race the fix targets: someone else took the last one first.
    rpcOk({ outcome: 'ok', deducted: 0, remaining: 0, capped: true });
    const res = await POST(req({ itemId: ITEM, quantity: 1 }, grant) as never);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('room_qr_none_on_hand');
  });

  it('hides a raw RPC failure behind a generic 500 (never leaks the DB message)', async () => {
    rpc.mockResolvedValueOnce({ data: null, error: { message: 'boom: constraint pk_x' } });
    const res = await POST(req({ itemId: ITEM, quantity: 1 }, grant) as never);
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('internal');
    expect(body.error.message).not.toContain('boom');
  });
});

describe('GET /api/room-qr/consume', () => {
  it('rejects with no grant', async () => {
    const res = await GET(getReq() as never);
    expect(res.status).toBe(401);
  });

  it('returns the room stock scoped to the grant org + room', async () => {
    const res = await GET(getReq(grant) as never);
    expect(res.status).toBe(200);
    expect(loadGuestRoomStock).toHaveBeenCalledWith('org-A', 'room-A');
  });
});
