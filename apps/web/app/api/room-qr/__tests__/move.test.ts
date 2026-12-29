vi.mock('@/lib/room-qr/grant-state', () => ({
  isGuestGrantActive: vi.fn().mockResolvedValue(true),
}));
import { describe, it, expect, vi, beforeEach } from 'vitest';

const rpc = vi.fn().mockResolvedValue({ data: { ok: true, moved: 2 }, error: null });
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: () => ({ rpc }) }));
vi.mock('@/lib/rate-limit', () => ({
  rateLimiters: { standard: {} },
  checkRateLimit: vi.fn().mockResolvedValue(null),
}));
vi.mock('@/lib/api/csrf', () => ({ assertSameOrigin: () => null }));
const { loggerError } = vi.hoisted(() => ({ loggerError: vi.fn() }));
vi.mock('@/lib/logger', () => ({ logger: { error: loggerError, warn: vi.fn() } }));
const { loadGuestMoveOptions } = vi.hoisted(() => ({
  loadGuestMoveOptions: vi.fn().mockResolvedValue({ items: [], rooms: [] }),
}));
vi.mock('@/lib/room-qr/load', () => ({ loadGuestMoveOptions }));

import { signGuestGrant } from '@/lib/room-qr/grant';
import { GRANT_COOKIE } from '@/lib/room-qr/guest-auth';
import { POST, GET } from '../move/route';

const ITEM = '11111111-1111-4111-8111-111111111111';
const DEST = '22222222-2222-4222-8222-222222222222';

function req(body: unknown, grant?: string) {
  return new Request('https://x/api/room-qr/move', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(grant ? { cookie: `${GRANT_COOKIE}=${grant}` } : {}),
    },
    body: JSON.stringify(body),
  });
}
function getReq(grant?: string) {
  return new Request('https://x/api/room-qr/move', {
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
  loadGuestMoveOptions.mockClear();
  loggerError.mockClear();
});

const ITEM_B = '44444444-4444-4444-8444-444444444444';
const oneLine = { toRoomId: DEST, lines: [{ fromItemId: ITEM, quantity: 2 }] };

describe('POST /api/room-qr/move', () => {
  it('rejects with no grant', async () => {
    const res = await POST(req(oneLine) as never);
    expect(res.status).toBe(401);
  });

  it('moves via ONE atomic call, from the GRANT room and submitter, never trusting a client source room', async () => {
    const res = await POST(req(oneLine, grant) as never);
    expect(res.status).toBe(200);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith(
      'room_qr_bulk_move_items',
      expect.objectContaining({
        p_org: 'org-A',
        p_from_room_id: 'room-A',
        p_to_room_id: DEST,
        p_lines: [{ from_item: ITEM, qty: 2 }],
        p_submitter: 'Jamie',
      }),
    );
  });

  it('applies every line of an order in a single call to the one destination', async () => {
    const res = await POST(
      req(
        {
          toRoomId: DEST,
          lines: [
            { fromItemId: ITEM, quantity: 2 },
            { fromItemId: ITEM_B, quantity: 4 },
          ],
        },
        grant,
      ) as never,
    );
    expect(res.status).toBe(200);
    // One transactional RPC for the whole order, not one per line.
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith(
      'room_qr_bulk_move_items',
      expect.objectContaining({
        p_lines: [
          { from_item: ITEM, qty: 2 },
          { from_item: ITEM_B, qty: 4 },
        ],
      }),
    );
    const body = (await res.json()) as { data: { moved: number; total: number } };
    expect(body.data).toMatchObject({ moved: 2, total: 2 });
  });

  it('rolls the whole order back on failure — no partial success', async () => {
    // The RPC reports a rolled-back batch; the route surfaces a clean retry, not a
    // "moved some of them" tally (there is nothing partial to report).
    rpc.mockResolvedValueOnce({
      data: { ok: false, rolledBack: true, error: 'only 1 on hand to move' },
      error: null,
    });
    const res = await POST(
      req(
        {
          toRoomId: DEST,
          lines: [
            { fromItemId: ITEM, quantity: 2 },
            { fromItemId: ITEM_B, quantity: 9 },
          ],
        },
        grant,
      ) as never,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('room_qr_move_failed');
  });

  it('rejects moving into the same (scanned) room', async () => {
    // Grant whose room is a real uuid so we can pass it as the destination and hit
    // the same-room guard (400) rather than the uuid-shape check (422).
    const uuidRoom = '33333333-3333-4333-8333-333333333333';
    const g = signGuestGrant({
      tokenHash: 'a'.repeat(64),
      roomId: uuidRoom,
      orgId: 'org-A',
      vertical: 'food_bank',
      name: 'Jamie',
    });
    const res = await POST(
      req({ toRoomId: uuidRoom, lines: [{ fromItemId: ITEM, quantity: 2 }] }, g) as never,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('room_qr_same_room');
    expect(rpc).not.toHaveBeenCalled();
  });

  // The guest only ever sees a summary, so the RPC's reason is the only record of
  // why the order didn't move. Without it a count drifting at Harbor has nothing to grep.
  it('logs a rolled-back order with the reason and the ids to trace it', async () => {
    rpc.mockResolvedValueOnce({
      data: { ok: false, rolledBack: true, error: 'only 1 on hand to move' },
      error: null,
    });
    await POST(req({ toRoomId: DEST, lines: [{ fromItemId: ITEM, quantity: 9 }] }, grant) as never);
    expect(loggerError).toHaveBeenCalledWith(
      'room-qr: bulk move failed',
      expect.objectContaining({
        orgId: 'org-A',
        fromRoomId: 'room-A',
        toRoomId: DEST,
        lines: 1,
        error: 'only 1 on hand to move',
      }),
    );
  });

  it('logs the transport error when the RPC call itself fails', async () => {
    rpc.mockResolvedValueOnce({ data: null, error: { message: 'network down' } });
    const res = await POST(req(oneLine, grant) as never);
    expect(res.status).toBe(400);
    expect(loggerError).toHaveBeenCalledWith(
      'room-qr: bulk move failed',
      expect.objectContaining({ error: 'network down' }),
    );
  });

  it('says nothing to the log when the order moves', async () => {
    await POST(req(oneLine, grant) as never);
    expect(loggerError).not.toHaveBeenCalled();
  });

  // The cap bounds how much writing one guest grant can drive in a single order.
  it('rejects an order beyond the line cap', async () => {
    const lines = Array.from({ length: 51 }, () => ({ fromItemId: ITEM, quantity: 1 }));
    const res = await POST(req({ toRoomId: DEST, lines }, grant) as never);
    expect(res.status).toBe(422);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('rejects an empty order', async () => {
    const res = await POST(req({ toRoomId: DEST, lines: [] }, grant) as never);
    expect(res.status).toBe(422);
    expect(rpc).not.toHaveBeenCalled();
  });
});

describe('GET /api/room-qr/move', () => {
  it('rejects with no grant', async () => {
    const res = await GET(getReq() as never);
    expect(res.status).toBe(401);
  });

  it('returns move options scoped to the grant org + room', async () => {
    const res = await GET(getReq(grant) as never);
    expect(res.status).toBe(200);
    expect(loadGuestMoveOptions).toHaveBeenCalledWith('org-A', 'room-A');
  });
});
