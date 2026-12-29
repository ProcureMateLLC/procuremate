import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';
// A type-only import of the module the mock below spreads: the repo forbids
// inline `import()` type annotations.
import type * as PricingManage from '@/lib/pricing/manage';

const getSession = vi.fn();
const checkRateLimit = vi.fn();
const requireUnlockedWorkspace = vi.fn();
const removeVendorPrice = vi.fn();
const supabase = { from: vi.fn() };

vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve(supabase),
}));
vi.mock('@/lib/auth/session', () => ({ getSession: () => getSession() }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: (...args: unknown[]) => checkRateLimit(...args),
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/billing/guard', () => ({
  requireUnlockedWorkspace: () => requireUnlockedWorkspace(),
}));
// importOriginal, so PRICE_IN_USE_REFUSAL below is the string the seam really
// throws rather than a copy this test could keep passing after it changed.
vi.mock('@/lib/pricing/manage', async (importOriginal) => ({
  ...(await importOriginal<typeof PricingManage>()),
  removeVendorPrice: (...args: unknown[]) => removeVendorPrice(...args),
}));

import { PRICE_IN_USE_REFUSAL } from '@/lib/pricing/manage';
import { DELETE } from '../[id]/price/route';

const ITEM = '11111111-1111-4111-8111-111111111111';
const PRICE = '22222222-2222-4222-8222-222222222222';

function request(query = `?priceId=${PRICE}`) {
  return {
    nextUrl: new URL(`http://test/api/inventory/${ITEM}/price${query}`),
  } as unknown as NextRequest;
}
const params = { params: Promise.resolve({ id: ITEM }) };

beforeEach(() => {
  vi.clearAllMocks();
  getSession.mockResolvedValue({ userId: 'u-1', organizationId: 'o-1' });
  checkRateLimit.mockResolvedValue(null);
  requireUnlockedWorkspace.mockResolvedValue(null);
  removeVendorPrice.mockResolvedValue({ removed: true });
});

describe('DELETE /api/inventory/[id]/price', () => {
  it('returns 401 before billing, rate, or delete work', async () => {
    getSession.mockResolvedValue(null);
    const res = await DELETE(request(), params);
    expect(res.status).toBe(401);
    expect(requireUnlockedWorkspace).not.toHaveBeenCalled();
    expect(checkRateLimit).not.toHaveBeenCalled();
    expect(removeVendorPrice).not.toHaveBeenCalled();
  });

  it('requires a priceId', async () => {
    const res = await DELETE(request(''), params);
    expect(res.status).toBe(400);
    expect(removeVendorPrice).not.toHaveBeenCalled();
  });

  it('delegates to removeVendorPrice with the session org and returns the deleted id', async () => {
    const res = await DELETE(request(), params);
    expect(removeVendorPrice).toHaveBeenCalledWith(supabase, {
      organizationId: 'o-1',
      inventoryItemId: ITEM,
      priceId: PRICE,
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ ok: true, data: { deleted: PRICE } });
  });

  it('404s instead of claiming a deletion when nothing matched', async () => {
    removeVendorPrice.mockResolvedValue({ removed: false });
    const res = await DELETE(request(), params);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { ok: boolean; error: { message: string } };
    expect(body.ok).toBe(false);
    expect(body.error.message).toBe('Price not found');
  });

  it('409s with the reason when a recommendation still points at the quote', async () => {
    removeVendorPrice.mockRejectedValue(new Error(PRICE_IN_USE_REFUSAL));

    const res = await DELETE(request(), params);

    // 409, not the 500 the raw foreign-key violation used to produce: the
    // delete can never succeed while that recommendation stands, so "try
    // again" would be a dead end.
    expect(res.status).toBe(409);
    const body = (await res.json()) as { ok: boolean; error: { message: string; code: string } };
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe('conflict');
    expect(body.error.message).toBe(
      'That price is attached to a savings recommendation — dismiss or accept that recommendation first',
    );
  });

  it('500s on a database fault without leaking its message', async () => {
    removeVendorPrice.mockRejectedValue(new Error('relation "vendor_prices" does not exist'));
    const res = await DELETE(request(), params);
    expect(res.status).toBe(500);
    const body = (await res.json()) as { ok: boolean; error: { message: string } };
    expect(body.error.message).not.toContain('vendor_prices');
  });
});
