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
const { loadGuestArrivals } = vi.hoisted(() => ({
  loadGuestArrivals: vi.fn().mockResolvedValue([]),
}));
vi.mock('@/lib/room-qr/load', () => ({ loadGuestArrivals }));

import { signGuestGrant } from '@/lib/room-qr/grant';
import { GRANT_COOKIE } from '@/lib/room-qr/guest-auth';
import { POST, GET } from '../receive/route';

const REQ = '11111111-1111-4111-8111-111111111111';

function post(body: unknown, grant?: string) {
  return new Request('https://x/api/room-qr/receive', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(grant ? { cookie: `${GRANT_COOKIE}=${grant}` } : {}),
    },
    body: JSON.stringify(body),
  });
}
function getReq(grant?: string) {
  return new Request('https://x/api/room-qr/receive', {
    headers: { ...(grant ? { cookie: `${GRANT_COOKIE}=${grant}` } : {}) },
  });
}

const grant = signGuestGrant({
  tokenHash: 'a'.repeat(64),
  roomId: 'room-A',
  orgId: 'org-A',
  vertical: 'food_bank',
  name: 'Jamie',
});

beforeEach(() => {
  rpc.mockReset();
  rpc.mockResolvedValue({ data: { status: 'received' }, error: null });
  loadGuestArrivals.mockClear();
  loadGuestArrivals.mockResolvedValue([]);
});

describe('POST /api/room-qr/receive', () => {
  it('rejects with no grant and never moves stock', async () => {
    const res = await POST(post({ requestId: REQ, receivedQuantity: 5 }) as never);
    expect(res.status).toBe(401);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('confirms via receive_request with the grant org + room, never the client', async () => {
    const res = await POST(post({ requestId: REQ, receivedQuantity: 12 }, grant) as never);
    expect(res.status).toBe(200);
    expect(rpc).toHaveBeenCalledWith(
      'receive_request',
      expect.objectContaining({
        p_org: 'org-A',
        p_room_id: 'room-A',
        p_request: REQ,
        p_received_quantity: 12,
        p_submitter: 'Jamie',
      }),
    );
  });

  it('passes a zero receipt through — the box never came, still closes the request', async () => {
    const res = await POST(post({ requestId: REQ, receivedQuantity: 0 }, grant) as never);
    expect(res.status).toBe(200);
    expect(rpc).toHaveBeenCalledWith(
      'receive_request',
      expect.objectContaining({ p_received_quantity: 0 }),
    );
  });

  it('rejects a negative quantity at validation (422) and never moves stock', async () => {
    const res = await POST(post({ requestId: REQ, receivedQuantity: -1 }, grant) as never);
    expect(res.status).toBe(422);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('maps a curated rejection (already received / wrong room) to a friendly 4xx', async () => {
    rpc.mockResolvedValueOnce({
      data: null,
      error: { message: 'invalid: request is not in transit (received)' },
    });
    const res = await POST(post({ requestId: REQ, receivedQuantity: 12 }, grant) as never);
    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).not.toContain('in_transit'); // no raw enum leak
  });

  it('hides a raw fault behind a 500', async () => {
    rpc.mockResolvedValueOnce({ data: null, error: { message: 'deadlock detected' } });
    const res = await POST(post({ requestId: REQ, receivedQuantity: 12 }, grant) as never);
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('internal');
    expect(body.error.message).not.toContain('deadlock');
  });
});

describe('GET /api/room-qr/receive', () => {
  it('rejects with no grant', async () => {
    const res = await GET(getReq() as never);
    expect(res.status).toBe(401);
  });

  it('returns the in-transit arrivals scoped to the grant room', async () => {
    loadGuestArrivals.mockResolvedValueOnce([
      { requestId: REQ, displayName: 'Gloves', quantity: 12 },
    ]);
    const res = await GET(getReq(grant) as never);
    expect(res.status).toBe(200);
    expect(loadGuestArrivals).toHaveBeenCalledWith('org-A', 'room-A');
    const body = (await res.json()) as { data: { arrivals: { requestId: string }[] } };
    expect(body.data.arrivals[0]?.requestId).toBe(REQ);
  });
});
