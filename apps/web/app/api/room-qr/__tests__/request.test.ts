vi.mock('@/lib/room-qr/grant-state', () => ({
  isGuestGrantActive: vi.fn().mockResolvedValue(true),
}));
import { describe, it, expect, vi, beforeEach } from 'vitest';

const rpc = vi.fn().mockResolvedValue({ data: 'req-1', error: null });
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: () => ({ rpc }) }));
vi.mock('@/lib/rate-limit', () => ({
  rateLimiters: { standard: {} },
  checkRateLimit: vi.fn().mockResolvedValue(null),
}));
vi.mock('@/lib/api/csrf', () => ({ assertSameOrigin: () => null }));
const { loadGuestRequestables, loadGuestRecipients } = vi.hoisted(() => ({
  loadGuestRequestables: vi.fn().mockResolvedValue([]),
  loadGuestRecipients: vi.fn().mockResolvedValue({ people: [], buildings: [], default: null }),
}));
vi.mock('@/lib/room-qr/load', () => ({ loadGuestRequestables, loadGuestRecipients }));
// The ask notification is best-effort and fires after the write; stub it so the POST
// tests assert the write path, not the fan-out (covered by lib/notifications tests).
const { notifyRequestsAsked } = vi.hoisted(() => ({
  notifyRequestsAsked: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/lib/notifications/write', () => ({ notifyRequestsAsked }));

import { signGuestGrant } from '@/lib/room-qr/grant';
import { GRANT_COOKIE } from '@/lib/room-qr/guest-auth';
import { POST, GET } from '../request/route';

function req(body: unknown, grant?: string) {
  return new Request('https://x/api/room-qr/request', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(grant ? { cookie: `${GRANT_COOKIE}=${grant}` } : {}),
    },
    body: JSON.stringify(body),
  });
}
function getReq(grant?: string) {
  return new Request('https://x/api/room-qr/request', {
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
  rpc.mockClear();
  rpc.mockResolvedValue({ data: 'req-1', error: null });
  loadGuestRequestables.mockClear();
  loadGuestRequestables.mockResolvedValue([]);
  loadGuestRecipients.mockClear();
  loadGuestRecipients.mockResolvedValue({ people: [], buildings: [], default: null });
  notifyRequestsAsked.mockClear();
});

// Guest catalog productKeys are real canonical_item_ids (RFC4122 uuids).
const SOAP = '11111111-1111-4111-8111-111111111111';
const WIPES = '22222222-2222-4222-8222-222222222222';

describe('POST /api/room-qr/request', () => {
  it('rejects with no grant and never writes', async () => {
    const res = await POST(
      req({ items: [{ productKey: SOAP, productName: 'Soap', quantity: 2 }] }) as never,
    );
    expect(res.status).toBe(401);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('records the ask against the grant org + room, stamped with the submitter', async () => {
    const res = await POST(
      req({ items: [{ productKey: SOAP, productName: 'Soap', quantity: 3 }] }, grant) as never,
    );
    expect(res.status).toBe(200);
    expect(rpc).toHaveBeenCalledWith(
      'room_qr_request_stock',
      expect.objectContaining({
        p_org: 'org-A',
        p_room_id: 'room-A',
        p_canonical_item_id: SOAP,
        p_display_name: 'Soap',
        p_qty: 3,
        p_submitter: 'Jamie',
      }),
    );
    const body = (await res.json()) as { data: { requested: number; failed: number } };
    expect(body.data).toEqual({ requested: 1, failed: 0 });
  });

  it('sends every line of a multi-item basket in one ask (PM-365)', async () => {
    const res = await POST(
      req(
        {
          items: [
            { productKey: SOAP, productName: 'Soap', quantity: 2 },
            { productKey: WIPES, productName: 'Wipes', quantity: 5 },
          ],
        },
        grant,
      ) as never,
    );
    expect(res.status).toBe(200);
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(rpc).toHaveBeenCalledWith(
      'room_qr_request_stock',
      expect.objectContaining({ p_canonical_item_id: SOAP, p_qty: 2 }),
    );
    expect(rpc).toHaveBeenCalledWith(
      'room_qr_request_stock',
      expect.objectContaining({ p_canonical_item_id: WIPES, p_qty: 5 }),
    );
    const body = (await res.json()) as { data: { requested: number; failed: number } };
    expect(body.data).toEqual({ requested: 2, failed: 0 });
  });

  it('stores a freeform / non-catalog line with a null canonical id (PM-366)', async () => {
    const res = await POST(
      req({ items: [{ productName: 'Blue nitrile gloves', quantity: 4 }] }, grant) as never,
    );
    expect(res.status).toBe(200);
    expect(rpc).toHaveBeenCalledWith(
      'room_qr_request_stock',
      expect.objectContaining({
        p_canonical_item_id: null,
        p_display_name: 'Blue nitrile gloves',
        p_qty: 4,
      }),
    );
    const body = (await res.json()) as { data: { requested: number } };
    expect(body.data.requested).toBe(1);
  });

  it('rejects a non-uuid, non-freeform key at validation (422) and never writes', async () => {
    const res = await POST(
      req({ items: [{ productKey: 'soap', productName: 'Soap', quantity: 1 }] }, grant) as never,
    );
    expect(res.status).toBe(422);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('rejects a non-positive quantity (422) and never writes', async () => {
    const res = await POST(
      req({ items: [{ productKey: SOAP, productName: 'Soap', quantity: 0 }] }, grant) as never,
    );
    expect(res.status).toBe(422);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('hides a raw RPC failure behind a generic 500 (never leaks the DB message)', async () => {
    rpc.mockResolvedValueOnce({ data: null, error: { message: 'boom: constraint pk_x' } });
    const res = await POST(
      req({ items: [{ productKey: SOAP, productName: 'Soap', quantity: 1 }] }, grant) as never,
    );
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('internal');
    expect(body.error.message).not.toContain('boom');
  });

  it('returns a friendly 422, not a 500, when the RPC rejects the ask (PM-364)', async () => {
    // A guest asking for a product the org doesn't stock is a validation error, not
    // a server crash — it must NOT 500 or page Sentry (that's what filled the error
    // budget). The clean message rides back to the guest.
    rpc.mockResolvedValueOnce({
      data: null,
      error: { message: "invalid: that product is not in this organisation's catalogue" },
    });
    const res = await POST(
      req({ items: [{ productKey: SOAP, productName: 'Soap', quantity: 1 }] }, grant) as never,
    );
    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('invalid');
    expect(body.error.message).toBe("That product is not in this organisation's catalogue");
  });

  it('reports a partial basket as 200 with a failed count, not an error', async () => {
    // First line lands, second fails on an unprefixed fault. Some asks got through,
    // so the guest is told what landed rather than seeing the whole basket rejected.
    rpc
      .mockResolvedValueOnce({ data: 'req-1', error: null })
      .mockResolvedValueOnce({ data: null, error: { message: 'boom: constraint' } });
    const res = await POST(
      req(
        {
          items: [
            { productKey: SOAP, productName: 'Soap', quantity: 1 },
            { productKey: WIPES, productName: 'Wipes', quantity: 1 },
          ],
        },
        grant,
      ) as never,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { requested: number; failed: number } };
    expect(body.data).toEqual({ requested: 1, failed: 1 });
  });

  it('escalates an all-failed basket to 500 when a real fault hides behind a validation error', async () => {
    // Line 1 is a plain `invalid:` (the guest's fault); line 2 is a genuine DB fault.
    // Nothing landed, so the whole basket must page (500) rather than be classified a
    // friendly 422 off the first line — a real outage must not hide as a client error.
    rpc
      .mockResolvedValueOnce({
        data: null,
        error: { message: "invalid: that product is not in this organisation's catalogue" },
      })
      .mockResolvedValueOnce({ data: null, error: { message: 'deadlock detected' } });
    const res = await POST(
      req(
        {
          items: [
            { productKey: SOAP, productName: 'Soap', quantity: 1 },
            { productKey: WIPES, productName: 'Wipes', quantity: 1 },
          ],
        },
        grant,
      ) as never,
    );
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('internal');
    expect(body.error.message).not.toContain('deadlock');
  });
});

describe('GET /api/room-qr/request', () => {
  it('rejects with no grant', async () => {
    const res = await GET(getReq() as never);
    expect(res.status).toBe(401);
  });

  it('returns the requestables scoped to the grant org + room', async () => {
    loadGuestRequestables.mockResolvedValueOnce([
      { productKey: 'soap', productName: 'Soap', suggested: { quantity: 12, basis: 'usual' } },
    ]);
    const res = await GET(getReq(grant) as never);
    expect(res.status).toBe(200);
    expect(loadGuestRequestables).toHaveBeenCalledWith('org-A', 'room-A');
    const body = (await res.json()) as { data: { items: { productKey: string }[] } };
    expect(body.data.items[0]?.productKey).toBe('soap');
  });
});
