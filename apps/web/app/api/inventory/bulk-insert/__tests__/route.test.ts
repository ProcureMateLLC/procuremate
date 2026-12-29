import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';
import { fakeFrom } from '@/tests/helpers/fake-supabase';

const fromMock = vi.fn();
const rpcMock = vi.fn();

vi.mock('@/lib/auth/session', () => ({
  getSession: () =>
    Promise.resolve({
      userId: 'user-1',
      organizationId: 'org-1',
      vertical: 'other',
      role: 'owner',
    }),
}));
vi.mock('@/lib/billing/guard', () => ({ requireUnlockedWorkspace: () => Promise.resolve(null) }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve({ from: fromMock, rpc: rpcMock }),
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: () => ({}) }));
vi.mock('@/lib/par/seed-pars-load', () => ({ seedRecommendedPars: () => Promise.resolve() }));

import { POST } from '../route';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('POST /api/inventory/bulk-insert bounds', () => {
  it('rejects more than 60 rows before any catalog read or inventory write', async () => {
    const req = request({
      items: Array.from({ length: 61 }, (_, index) => ({ name: `Item ${index}`, quantity: 1 })),
    });
    const response = await POST(req);
    expect(response.status).toBe(422);
    expect(fromMock).not.toHaveBeenCalled();
  });

  it('rejects a JSON body over 1 MB even without relying on Content-Length middleware', async () => {
    const response = await POST(request({ padding: 'x'.repeat(1_000_100) }));
    expect(response.status).toBe(413);
    expect(fromMock).not.toHaveBeenCalled();
  });

  it('saves stale photo payloads with only the stock confirmation response', async () => {
    const itemId = '33333333-3333-4333-8333-333333333333';
    const canonicalId = '44444444-4444-4444-8444-444444444444';
    wireCatalog([
      {
        id: canonicalId,
        canonical_name: 'Gloves',
        alt_names: [],
        category: null,
        unit_of_measure: null,
      },
    ]);
    rpcMock.mockResolvedValue({ data: itemId, error: null });

    const response = await POST(
      request({
        items: [
          {
            name: 'Gloves',
            quantity: 1,
            appearance: {
              storage_key: 'org-1/user-1/scans/photo.jpg',
              region_box: [10, 20, 300, 400],
            },
          },
        ],
        location_id: '55555555-5555-4555-8555-555555555555',
      }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: unknown };
    expect(body.data).toEqual({ inserted: 1, ids: [itemId] });
  });

  it('matches a product that sits past the first 1,000 rows of the shared catalog', async () => {
    // PostgREST answers at most 1,000 rows and drops the rest without an error.
    // Test suites had grown the `other` catalog past that, so an unpaged read
    // here refused a workspace's own product as "Couldn't match 1 item".
    const itemId = '33333333-3333-4333-8333-333333333333';
    const filler = Array.from({ length: 1_200 }, (_, n) => ({
      id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
      canonical_name: `Unrelated Product ${n}`,
      alt_names: [],
      category: null,
      unit_of_measure: null,
    }));
    const gloves = {
      id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      canonical_name: 'Nitrile Gloves',
      alt_names: [],
      category: null,
      unit_of_measure: null,
    };
    wireCatalog([...filler, gloves], { maxRows: 1000 });
    rpcMock.mockResolvedValue({ data: itemId, error: null });

    const response = await POST(request({ items: [{ name: 'Nitrile Gloves', quantity: 2 }] }));

    expect(response.status).toBe(200);
    expect(rpcMock).toHaveBeenCalledWith(
      'create_inventory_item',
      expect.objectContaining({ p_canonical_item_id: gloves.id, p_initial_quantity: 2 }),
    );
  });
});

/** The catalog through the filter-applying fake; every other table reads empty. */
function wireCatalog(rows: Record<string, unknown>[], options: { maxRows?: number } = {}) {
  const catalog = fakeFrom({ canonical_items: rows }, options);
  fromMock.mockImplementation((table: string) =>
    table === 'canonical_items'
      ? catalog(table)
      : { select: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }) },
  );
}

function request(body: unknown): NextRequest {
  return new Request('http://test/api/inventory/bulk-insert', {
    method: 'POST',
    body: JSON.stringify(body),
  }) as unknown as NextRequest;
}
