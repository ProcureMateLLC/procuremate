import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

const rpcMock = vi.fn();
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve({ rpc: rpcMock }),
}));
vi.mock('@/lib/auth/session', () => ({
  getSession: () => Promise.resolve({ userId: 'u-1', organizationId: 'o-1' }),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  rateLimiters: { standard: {} },
}));

import { POST } from '../route';

const DEST = '22222222-2222-4222-8222-222222222222';
const A = '11111111-1111-4111-8111-111111111111';
const B = '33333333-3333-4333-8333-333333333333';

function req(body: unknown) {
  return new Request('http://test/api/inventory/bulk-transfer', {
    method: 'POST',
    body: JSON.stringify(body),
  }) as unknown as NextRequest;
}

beforeEach(() => rpcMock.mockReset());

describe('POST /api/inventory/bulk-transfer', () => {
  it('moves the whole order through ONE atomic bulk_move_to_room call', async () => {
    rpcMock.mockResolvedValueOnce({ data: { ok: true, moved: 2, skipped: 1 }, error: null });
    const res = await POST(req({ item_ids: [A, B], to_location_id: DEST }));
    expect(res.status).toBe(200);
    expect(rpcMock).toHaveBeenCalledTimes(1);
    expect(rpcMock).toHaveBeenCalledWith('bulk_move_to_room', {
      p_to_room_id: DEST,
      p_item_ids: [A, B],
    });
    const json = (await res.json()) as { data: { moved: number; skipped: number } };
    expect(json.data).toMatchObject({ moved: 2, skipped: 1 });
  });

  it('reports a clean retry (409) when the batch rolls back — never a partial move', async () => {
    rpcMock.mockResolvedValueOnce({
      data: { ok: false, rolledBack: true, error: 'not found: item …' },
      error: null,
    });
    const res = await POST(req({ item_ids: [A], to_location_id: DEST }));
    expect(res.status).toBe(409);
    const json = (await res.json()) as { error: { code: string } };
    expect(json.error.code).toBe('bulk_move_rolled_back');
  });

  it('rejects a non-uuid destination before touching the DB', async () => {
    const res = await POST(req({ item_ids: [A], to_location_id: 'not-a-uuid' }));
    expect(res.status).toBe(422);
    expect(rpcMock).not.toHaveBeenCalled();
  });
});
