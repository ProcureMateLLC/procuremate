import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';
import { fakeFrom } from '@/tests/helpers/fake-supabase';

const rpcMock = vi.fn();
const fromMock = vi.fn();
const serviceRpcMock = vi.fn();
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve({ rpc: rpcMock, from: fromMock }),
}));
vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: () => ({ rpc: serviceRpcMock }),
}));
vi.mock('@/lib/auth/session', () => ({
  getSession: () =>
    Promise.resolve({ userId: 'u-1', organizationId: 'o-1', vertical: 'restaurant' }),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/logger', () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import { POST } from '../route';

const CANONICAL_ID = '11111111-1111-4111-8111-111111111111';
const AUTO_CANONICAL_ID = '22222222-2222-4222-8222-222222222222';

/**
 * Stub the catalog lookup with the given canonicals; queries other tables
 * (inventory_items update etc.) resolve to a successful no-op.
 */
function stubCanonicals(rows: Record<string, unknown>[]) {
  const catalog = fakeFrom({ canonical_items: rows });
  fromMock.mockImplementation((table: string) => {
    if (table === 'canonical_items') return catalog(table);
    if (table === 'canonical_redirects') {
      // PM-253: followRedirect always checks for a redirect after a catalog
      // match; no redirects configured in this test suite, so answer "none".
      return {
        select: () => ({
          eq: () => ({ maybeSingle: () => Promise.resolve({ data: null, error: null }) }),
        }),
      };
    }
    if (table === 'inventory_items') {
      return { update: () => ({ eq: () => Promise.resolve({ error: null }) }) };
    }
    return { select: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }) };
  });
}

function stubServiceCanonicalResolution(
  idToReturn: string | null,
  err: { message: string } | null,
) {
  serviceRpcMock.mockImplementation((_name: string, args: Record<string, unknown>) => ({
    single: () =>
      Promise.resolve({
        data: idToReturn
          ? {
              id: idToReturn,
              canonical_name: args.p_name,
              alt_names: [args.p_alt_name],
              category: args.p_category,
              unit_of_measure: args.p_unit,
            }
          : null,
        error: err,
      }),
  }));
}

beforeEach(() => {
  rpcMock.mockReset();
  fromMock.mockReset();
  serviceRpcMock.mockReset();
});

describe('POST /api/inventory', () => {
  it('uses an explicit canonical_item_id when provided', async () => {
    stubCanonicals([]);
    rpcMock.mockResolvedValueOnce({ data: 'item-1', error: null });
    const req = new Request('http://test/api/inventory', {
      method: 'POST',
      body: JSON.stringify({
        canonical_item_id: CANONICAL_ID,
        display_name: 'Gloves',
        quantity_on_hand: 5,
        initial_source: 'purchased',
      }),
    });
    const res = await POST(req as unknown as NextRequest);
    expect(rpcMock).toHaveBeenCalledWith(
      'create_inventory_item',
      expect.objectContaining({
        p_canonical_item_id: CANONICAL_ID,
        p_display_name: 'Gloves',
        p_initial_quantity: 5,
        p_source: 'purchased',
      }),
    );
    expect(res.status).toBe(201);
  });

  it('auto-creates a canonical when display_name does not match any existing row', async () => {
    stubCanonicals([]); // empty catalog
    stubServiceCanonicalResolution(AUTO_CANONICAL_ID, null);
    rpcMock.mockResolvedValueOnce({ data: 'item-new', error: null });

    const req = new Request('http://test/api/inventory', {
      method: 'POST',
      body: JSON.stringify({
        display_name: 'water',
        category: 'hygiene',
        unit: 'ea',
        quantity_on_hand: 7,
      }),
    });
    const res = await POST(req as unknown as NextRequest);
    expect(res.status).toBe(201);
    expect(serviceRpcMock).toHaveBeenCalledWith(
      'resolve_exact_canonical_product',
      expect.objectContaining({ p_name: 'Water', p_expected_catalog: [] }),
    );
    expect(rpcMock).toHaveBeenCalledWith(
      'create_inventory_item',
      expect.objectContaining({
        p_canonical_item_id: AUTO_CANONICAL_ID,
        p_display_name: 'water',
        p_initial_quantity: 7,
      }),
    );
  });

  it('returns 500 with a clear message when auto-canonical insert fails', async () => {
    stubCanonicals([]);
    stubServiceCanonicalResolution(null, { message: 'db error' });
    const req = new Request('http://test/api/inventory', {
      method: 'POST',
      body: JSON.stringify({ display_name: 'water', quantity_on_hand: 1 }),
    });
    const res = await POST(req as unknown as NextRequest);
    expect(res.status).toBe(500);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('uses an existing canonical match without auto-create', async () => {
    stubCanonicals([
      {
        id: CANONICAL_ID,
        canonical_name: 'Gloves',
        alt_names: [],
        category: null,
        unit_of_measure: null,
      },
    ]);
    rpcMock.mockResolvedValueOnce({ data: 'item-1', error: null });
    const req = new Request('http://test/api/inventory', {
      method: 'POST',
      body: JSON.stringify({ display_name: 'Gloves', quantity_on_hand: 2 }),
    });
    const res = await POST(req as unknown as NextRequest);
    expect(res.status).toBe(201);
    expect(rpcMock).toHaveBeenCalledWith(
      'create_inventory_item',
      expect.objectContaining({ p_canonical_item_id: CANONICAL_ID, p_initial_quantity: 2 }),
    );
    expect(serviceRpcMock).not.toHaveBeenCalled();
  });

  it('persists unit / primary_vendor / reorder_point via update_inventory_metadata RPC', async () => {
    stubCanonicals([
      {
        id: CANONICAL_ID,
        canonical_name: 'Gloves',
        alt_names: [],
        category: null,
        unit_of_measure: null,
      },
    ]);
    rpcMock.mockImplementation((fn: string) => {
      if (fn === 'create_inventory_item') return Promise.resolve({ data: 'item-1', error: null });
      if (fn === 'update_inventory_metadata') return Promise.resolve({ data: null, error: null });
      return Promise.resolve({ data: null, error: { message: 'unknown rpc' } });
    });

    const req = new Request('http://test/api/inventory', {
      method: 'POST',
      body: JSON.stringify({
        display_name: 'Gloves',
        quantity_on_hand: 1,
        unit: 'box',
        primary_vendor: 'Costco',
        reorder_point: 12,
        category: 'ppe',
      }),
    });
    const res = await POST(req as unknown as NextRequest);
    expect(res.status).toBe(201);
    expect(rpcMock).toHaveBeenCalledWith(
      'update_inventory_metadata',
      expect.objectContaining({
        p_item: 'item-1',
        p_unit: 'box',
        p_primary_vendor: 'Costco',
        p_reorder_point: 12,
        p_category: 'ppe',
      }),
    );
  });
});
