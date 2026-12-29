import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';
import { fakeFrom } from '@/tests/helpers/fake-supabase';

const rpcMock = vi.fn();
const fromMock = vi.fn();
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve({ rpc: rpcMock, from: fromMock }),
}));
vi.mock('@/lib/auth/session', () => ({
  getSession: () =>
    Promise.resolve({
      userId: 'u-1',
      organizationId: 'o-1',
      vertical: 'other',
      role: 'owner',
    }),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  rateLimiters: { standard: {} },
}));

import { POST } from '../import/route';

beforeEach(() => {
  rpcMock.mockReset();
  fromMock.mockReset();
});

function mockCanonicals(existing: { id: string; display_name: string }[] = []) {
  const catalog = fakeFrom({
    canonical_items: [
      { id: 'c-1', canonical_name: 'gloves', alt_names: [], category: 'consumable' },
    ],
  });
  fromMock.mockImplementation((table: string) => {
    if (table === 'canonical_items') return catalog(table);
    // inventory_items: the batched existence check — select().eq().in().is() → { data: rows }.
    return {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      in: vi.fn().mockReturnThis(),
      is: vi.fn().mockResolvedValue({ data: existing }),
    };
  });
}

describe('POST /api/inventory/import', () => {
  it('creates new inventory_items via RPC for unseen names', async () => {
    mockCanonicals();
    rpcMock
      .mockResolvedValueOnce({ data: 'new-1', error: null }) // create_inventory_item
      .mockResolvedValueOnce({ data: { ok: true, results: [] }, error: null }); // bulk (not called)
    const req = new Request('http://test/api/inventory/import', {
      method: 'POST',
      body: JSON.stringify({ rows: [{ display_name: 'gloves', quantity_on_hand: 5 }] }),
    });
    const res = await POST(req as unknown as NextRequest);
    expect(rpcMock).toHaveBeenCalledWith(
      'create_inventory_item',
      expect.objectContaining({ p_canonical_item_id: 'c-1', p_initial_quantity: 5 }),
    );
    expect(res.status).toBe(200);
  });

  it('rejects rows that do not match a canonical item', async () => {
    mockCanonicals();
    const req = new Request('http://test/api/inventory/import', {
      method: 'POST',
      body: JSON.stringify({
        rows: [{ display_name: 'mystery thing', quantity_on_hand: 1 }],
      }),
    });
    const res = await POST(req as unknown as NextRequest);
    expect(rpcMock).not.toHaveBeenCalled();
    expect(res.status).toBe(400);
  });

  it('routes an already-existing item to the bulk-adjust path, not create', async () => {
    // The batched existence check returns a matching row → the item must be
    // adjusted (bulk_apply_inventory_changes), never re-created.
    mockCanonicals([{ id: 'inv-1', display_name: 'gloves' }]);
    rpcMock.mockResolvedValueOnce({ data: { ok: true, results: [] }, error: null });
    const req = new Request('http://test/api/inventory/import', {
      method: 'POST',
      body: JSON.stringify({ rows: [{ display_name: 'gloves', quantity_on_hand: 3 }] }),
    });
    const res = await POST(req as unknown as NextRequest);
    expect(rpcMock).toHaveBeenCalledWith(
      'bulk_apply_inventory_changes',
      expect.objectContaining({ p_changes: expect.any(Array) }),
    );
    expect(rpcMock).not.toHaveBeenCalledWith('create_inventory_item', expect.anything());
    expect(res.status).toBe(200);
  });
});
