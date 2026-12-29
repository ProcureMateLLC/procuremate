import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';
import { fakeFrom } from '@/tests/helpers/fake-supabase';

const rpcMock = vi.fn();
const fromMock = vi.fn();
const resolveMock = vi.fn();

vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve({ rpc: rpcMock, from: fromMock }),
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: () => ({ from: vi.fn() }) }));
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
vi.mock('@/lib/inventory/resolve-canonical', () => ({
  resolveOrCreateCanonical: (...args: unknown[]) => resolveMock(...args) as Promise<unknown>,
}));

import { POST } from '../confirm/route';

beforeEach(() => {
  rpcMock.mockReset();
  fromMock.mockReset();
  resolveMock.mockReset();
  // canonical_items catalog read → empty (resolveOrCreateCanonical is mocked).
  const catalog = fakeFrom({ canonical_items: [] });
  fromMock.mockImplementation((table: string) =>
    table === 'canonical_items'
      ? catalog(table)
      : { select: vi.fn().mockReturnThis(), eq: vi.fn().mockResolvedValue({ data: [] }) },
  );
  rpcMock.mockResolvedValue({ data: 'item-x', error: null });
});

describe('POST /api/chat/confirm', () => {
  it('stocks a catalog match using the resolved canonical id + tidy name', async () => {
    resolveMock.mockResolvedValue({ id: 'c-1', displayName: 'Gloves' });
    const req = new Request('http://test/api/chat/confirm', {
      method: 'POST',
      body: JSON.stringify({
        items: [{ name: 'gloves', quantity: 3 }],
        location_id: '11111111-2222-4333-8444-555555555555',
      }),
    });
    const res = await POST(req as unknown as NextRequest);
    expect(rpcMock).toHaveBeenCalledWith(
      'create_inventory_item',
      expect.objectContaining({
        p_canonical_item_id: 'c-1',
        p_display_name: 'Gloves',
        p_initial_quantity: 3,
        p_source: 'manual',
        p_room_id: '11111111-2222-4333-8444-555555555555',
      }),
    );
    expect(res.status).toBe(200);
  });

  it('auto-creates + stocks items not in the catalog instead of rejecting them', async () => {
    // Old behavior 400'd on any unmatched row ("We couldn't match: bed, soda").
    // Now every reviewed row is resolved-or-created and stocked.
    resolveMock.mockImplementation((_sb: unknown, _svc: unknown, args: { displayName: string }) =>
      Promise.resolve({
        id: `c-${args.displayName}`,
        displayName: args.displayName === 'soda' ? 'Soda' : 'Bed',
      }),
    );
    const req = new Request('http://test/api/chat/confirm', {
      method: 'POST',
      body: JSON.stringify({
        items: [
          { name: 'bed', quantity: 5 },
          { name: 'soda', quantity: 6 },
        ],
        location_id: '11111111-2222-4333-8444-555555555555',
      }),
    });
    const res = await POST(req as unknown as NextRequest);
    expect(res.status).toBe(200);
    expect(rpcMock).toHaveBeenCalledTimes(2);
    const body = (await res.json()) as { data: { inserted: number } };
    expect(body.data.inserted).toBe(2);
  });

  it('rejects a confirm without a room (PM-168 — no silent Unassigned adds)', async () => {
    resolveMock.mockResolvedValue({ id: 'c-1', displayName: 'Gloves' });
    const req = new Request('http://test/api/chat/confirm', {
      method: 'POST',
      body: JSON.stringify({ items: [{ name: 'gloves', quantity: 3 }] }),
    });
    const res = await POST(req as unknown as NextRequest);
    expect(res.status).toBe(422);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('rejects more than 100 confirmation rows before any inventory write', async () => {
    const req = new Request('http://test/api/chat/confirm', {
      method: 'POST',
      body: JSON.stringify({
        items: Array.from({ length: 101 }, (_, index) => ({
          name: `Item ${index}`,
          quantity: 1,
        })),
        location_id: '11111111-2222-4333-8444-555555555555',
      }),
    });
    const res = await POST(req as unknown as NextRequest);
    expect(res.status).toBe(422);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('rejects a chunked JSON body over 1 MB before parsing or writing', async () => {
    const req = new Request('http://test/api/chat/confirm', {
      method: 'POST',
      body: JSON.stringify({ padding: 'x'.repeat(1_000_100) }),
    });
    const res = await POST(req as unknown as NextRequest);
    expect(res.status).toBe(413);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('saves stale photo payloads with only the stock confirmation response', async () => {
    resolveMock.mockResolvedValue({ id: 'c-1', displayName: 'Gloves' });
    const req = new Request('http://test/api/chat/confirm', {
      method: 'POST',
      body: JSON.stringify({
        items: [
          {
            name: 'gloves',
            quantity: 3,
            appearance: {
              storage_key: 'o-1/u-1/scans/photo.jpg',
              region_box: [-5, 20, 1005, 900],
            },
          },
        ],
        location_id: '11111111-2222-4333-8444-555555555555',
        appearance_source: 'onboarding_scan',
      }),
    });
    const res = await POST(req as unknown as NextRequest);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: unknown };
    expect(body.data).toEqual({ inserted: 1, ids: ['item-x'] });
  });
});
