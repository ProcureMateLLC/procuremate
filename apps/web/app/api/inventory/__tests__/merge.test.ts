import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

const sessionMock = vi.hoisted(() => vi.fn());
const fromMock = vi.hoisted(() => vi.fn());
const rpcMock = vi.hoisted(() => vi.fn());
const auditMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve({ from: fromMock, rpc: rpcMock }),
}));
vi.mock('@/lib/auth/session', () => ({ getSession: sessionMock }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/audit/log', () => ({ audit: auditMock }));

import { POST } from '../merge/route';

const LOSER_ID = '11111111-1111-4111-8111-111111111111';
const SURVIVOR_ID = '22222222-2222-4222-8222-222222222222';
const CANON_A = '33333333-3333-4333-8333-333333333333';
const CANON_B = '44444444-4444-4444-8444-444444444444';

const SESSION = {
  userId: 'u-1',
  email: 'owner@example.com',
  organizationId: 'o-1',
  role: 'owner',
};

function req(body: unknown) {
  return new Request('http://test/api/inventory/merge', {
    method: 'POST',
    body: JSON.stringify(body),
  }) as unknown as NextRequest;
}

/** Stub the `.select().in().is()` chain the route uses to load the pair. */
function stubRows(
  rows: { id: string; canonical_item_id: string | null }[],
  error: { message: string } | null = null,
) {
  fromMock.mockImplementation(() => ({
    select: () => ({
      in: () => ({
        is: () => Promise.resolve({ data: rows, error }),
      }),
    }),
  }));
}

beforeEach(() => {
  sessionMock.mockReset();
  fromMock.mockReset();
  rpcMock.mockReset();
  auditMock.mockReset();
  sessionMock.mockResolvedValue(SESSION);
  auditMock.mockResolvedValue(undefined);
});

describe('POST /api/inventory/merge', () => {
  it('401 when unauthenticated', async () => {
    sessionMock.mockResolvedValueOnce(null);
    const res = await POST(req({ loserItemId: LOSER_ID, survivorItemId: SURVIVOR_ID }));
    expect(res.status).toBe(401);
    expect(fromMock).not.toHaveBeenCalled();
  });

  it('422 on an invalid body', async () => {
    const res = await POST(req({ loserItemId: 'not-a-uuid', survivorItemId: SURVIVOR_ID }));
    expect(res.status).toBe(422);
    expect(fromMock).not.toHaveBeenCalled();
  });

  it("422 'Pick two different items.' when loser and survivor are the same id", async () => {
    stubRows([{ id: LOSER_ID, canonical_item_id: CANON_A }]);
    const res = await POST(req({ loserItemId: LOSER_ID, survivorItemId: LOSER_ID }));
    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toBe('Pick two different items.');
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("422 'Item not found.' when an item is missing or foreign (RLS-filtered out)", async () => {
    // Only the loser row comes back — the survivor id is absent from the
    // org-scoped select, same as it would be if it belonged to another org.
    stubRows([{ id: LOSER_ID, canonical_item_id: CANON_A }]);
    const res = await POST(req({ loserItemId: LOSER_ID, survivorItemId: SURVIVOR_ID }));
    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toBe('Item not found.');
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("422 'These are already the same product.' for a same-canonical pair", async () => {
    stubRows([
      { id: LOSER_ID, canonical_item_id: CANON_A },
      { id: SURVIVOR_ID, canonical_item_id: CANON_A },
    ]);
    const res = await POST(req({ loserItemId: LOSER_ID, survivorItemId: SURVIVOR_ID }));
    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toBe('These are already the same product.');
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('422 when an item has a null canonical_item_id', async () => {
    stubRows([
      { id: LOSER_ID, canonical_item_id: null },
      { id: SURVIVOR_ID, canonical_item_id: CANON_B },
    ]);
    const res = await POST(req({ loserItemId: LOSER_ID, survivorItemId: SURVIVOR_ID }));
    expect(res.status).toBe(422);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('403 with the cleaned message when the RPC raises forbidden:', async () => {
    stubRows([
      { id: LOSER_ID, canonical_item_id: CANON_A },
      { id: SURVIVOR_ID, canonical_item_id: CANON_B },
    ]);
    rpcMock.mockResolvedValueOnce({
      data: null,
      error: { message: 'forbidden: capability' },
    });
    const res = await POST(req({ loserItemId: LOSER_ID, survivorItemId: SURVIVOR_ID }));
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toBe('capability');
    expect(auditMock).not.toHaveBeenCalled();
  });

  it('422 with the cleaned message when the RPC raises invalid:', async () => {
    stubRows([
      { id: LOSER_ID, canonical_item_id: CANON_A },
      { id: SURVIVOR_ID, canonical_item_id: CANON_B },
    ]);
    rpcMock.mockResolvedValueOnce({
      data: null,
      error: { message: 'invalid: nothing to merge' },
    });
    const res = await POST(req({ loserItemId: LOSER_ID, survivorItemId: SURVIVOR_ID }));
    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toBe('nothing to merge');
    expect(auditMock).not.toHaveBeenCalled();
  });

  it('200 passes the RPC summary through the ok envelope and audits the merge', async () => {
    stubRows([
      { id: LOSER_ID, canonical_item_id: CANON_A },
      { id: SURVIVOR_ID, canonical_item_id: CANON_B },
    ]);
    const summary = { rows_combined: 3, rows_repointed: 2, survivor_total_quantity: 10 };
    rpcMock.mockResolvedValueOnce({ data: summary, error: null });
    const res = await POST(req({ loserItemId: LOSER_ID, survivorItemId: SURVIVOR_ID }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; data: typeof summary };
    expect(body).toEqual({ ok: true, data: summary });
    expect(rpcMock).toHaveBeenCalledWith('merge_inventory_skus', {
      p_loser_canonical_id: CANON_A,
      p_survivor_canonical_id: CANON_B,
    });
    expect(auditMock).toHaveBeenCalledWith(
      SESSION,
      'bulk_inventory_action',
      expect.objectContaining({
        target_type: 'inventory_items',
        target_id: SURVIVOR_ID,
        metadata: expect.objectContaining({
          action: 'merge_skus',
          loser_item_id: LOSER_ID,
          survivor_item_id: SURVIVOR_ID,
          loser_canonical_id: CANON_A,
          survivor_canonical_id: CANON_B,
          ...summary,
        }),
      }),
    );
  });
});
