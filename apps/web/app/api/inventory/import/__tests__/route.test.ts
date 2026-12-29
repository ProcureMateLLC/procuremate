import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';
import { fakeFrom } from '@/tests/helpers/fake-supabase';

const {
  getSessionMock,
  checkRateLimitMock,
  fromMock,
  createInventoryItemMock,
  updateInventoryMetadataMock,
  bulkApplyMock,
} = vi.hoisted(() => ({
  getSessionMock: vi.fn(),
  checkRateLimitMock: vi.fn(),
  fromMock: vi.fn(),
  createInventoryItemMock: vi.fn(),
  updateInventoryMetadataMock: vi.fn(),
  bulkApplyMock: vi.fn(),
}));

vi.mock('@/lib/auth/session', () => ({ getSession: getSessionMock }));
vi.mock('@/lib/rate-limit', () => ({
  rateLimiters: { ai: {}, standard: {}, webhook: {} },
  checkRateLimit: checkRateLimitMock,
}));
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve({ from: fromMock }),
}));
vi.mock('@/lib/inventory/writes', () => ({
  createInventoryItem: createInventoryItemMock,
  updateInventoryMetadata: updateInventoryMetadataMock,
  bulkApplyInventoryChanges: bulkApplyMock,
}));

import { POST } from '../route';

// canonical_items: the keyset-paged catalog read ; inventory_items: .select().eq().in().is()
function wireSupabase(canonicals: Record<string, unknown>[], existing: unknown[]) {
  const catalog = fakeFrom({ canonical_items: canonicals });
  fromMock.mockImplementation((table: string) =>
    table === 'canonical_items'
      ? catalog(table)
      : {
          select: () => ({
            eq: () => ({
              in: () => ({ is: () => Promise.resolve({ data: existing, error: null }) }),
            }),
          }),
        },
  );
}

function makeReq(rows: unknown[]): NextRequest {
  return new Request('http://test/api/inventory/import', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ rows }),
  }) as unknown as NextRequest;
}

const CANON = {
  id: 'c1',
  canonical_name: 'Canada Dry Ginger Ale Can',
  alt_names: [],
  category: 'beverages',
  unit_of_measure: 'case',
};

beforeEach(() => {
  vi.clearAllMocks();
  getSessionMock.mockResolvedValue({
    userId: 'u1',
    organizationId: 'org1',
    vertical: 'other',
    role: 'owner',
  });
  checkRateLimitMock.mockResolvedValue(null);
  createInventoryItemMock.mockResolvedValue('item-1');
  updateInventoryMetadataMock.mockResolvedValue(undefined);
});

describe('POST /api/inventory/import — unit persistence', () => {
  it('falls back to the canonical unit_of_measure when the CSV row has no unit', async () => {
    wireSupabase([CANON], []); // no existing item → create path
    const res = await POST(
      makeReq([{ display_name: 'Canada Dry Ginger Ale Can', quantity_on_hand: 50 }]),
    );
    expect(res.status).toBe(200);
    expect(createInventoryItemMock).toHaveBeenCalledTimes(1);
    expect(updateInventoryMetadataMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ itemId: 'item-1', unit: 'case' }),
    );
  });

  it('persists the CSV-provided unit over the canonical default', async () => {
    wireSupabase([CANON], []);
    const res = await POST(
      makeReq([
        { display_name: 'Canada Dry Ginger Ale Can', quantity_on_hand: 50, unit: '12 pack' },
      ]),
    );
    expect(res.status).toBe(200);
    expect(updateInventoryMetadataMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ itemId: 'item-1', unit: '12 pack' }),
    );
  });
});
