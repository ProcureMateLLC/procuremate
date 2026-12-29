vi.mock('@/lib/room-qr/grant-state', () => ({
  isGuestGrantActive: vi.fn().mockResolvedValue(true),
}));
import { describe, it, expect, vi, beforeEach } from 'vitest';

const rpc = vi.fn().mockResolvedValue({ data: 'item-x', error: null });
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: () => ({ rpc }) }));
vi.mock('@/lib/inventory/resolve-canonical', () => ({
  resolveOrCreateCanonical: vi
    .fn()
    .mockResolvedValue({ id: 'canon-1', displayName: 'Beans', category: 'food', unit: 'can' }),
}));
vi.mock('@/lib/rate-limit', () => ({
  rateLimiters: { standard: {} },
  checkRateLimit: vi.fn().mockResolvedValue(null),
}));
vi.mock('@/lib/api/csrf', () => ({ assertSameOrigin: () => null }));

import { signGuestGrant } from '@/lib/room-qr/grant';
import { GRANT_COOKIE } from '@/lib/room-qr/guest-auth';
import { POST } from '../confirm/route';

function req(body: unknown, grant?: string) {
  return new Request('https://x/api/room-qr/confirm', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(grant ? { cookie: `${GRANT_COOKIE}=${grant}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

beforeEach(() => rpc.mockClear());

describe('POST /api/room-qr/confirm', () => {
  const grant = signGuestGrant({
    tokenHash: 'a'.repeat(64),
    roomId: 'room-A',
    orgId: 'org-A',
    vertical: 'food_bank',
    name: 'Jamie',
  });

  it('rejects with no grant', async () => {
    const res = await POST(req({ items: [{ name: 'Beans', quantity: 2 }] }) as never);
    expect(res.status).toBe(401);
  });

  it('returns 207 with partial-write message when RPC fails after first success', async () => {
    rpc
      .mockResolvedValueOnce({ data: 'item-x', error: null })
      .mockResolvedValueOnce({ data: null, error: { message: 'boom' } });
    const res = await POST(
      req(
        {
          items: [
            { name: 'Beans', quantity: 2 },
            { name: 'Rice', quantity: 1 },
          ],
        },
        grant,
      ) as never,
    );
    expect(res.status).toBe(207);
    const body = (await res.json()) as { ok: boolean; error: { code: string; message: string } };
    expect(body.error.code).toBe('room_qr_partial_write');
    expect(body.error.message).toContain('Saved 1 of 2');
  });

  it('writes to the grant room and IGNORES any room_id in the body', async () => {
    const res = await POST(
      req({ items: [{ name: 'Beans', quantity: 2 }], room_id: 'room-EVIL' }, grant) as never,
    );
    expect(res.status).toBe(200);
    expect(rpc).toHaveBeenCalledWith(
      'room_qr_add_item',
      expect.objectContaining({
        p_org: 'org-A',
        p_room_id: 'room-A',
        p_qty: 2,
        p_submitter: 'Jamie',
      }),
    );
    // never the body's room
    expect(rpc.mock.calls[0]?.[1]?.p_room_id).not.toBe('room-EVIL');
  });
});
