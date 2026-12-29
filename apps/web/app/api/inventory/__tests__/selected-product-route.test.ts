import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';
const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  billing: vi.fn(),
  access: vi.fn(),
  rpc: vi.fn(),
  seller: vi.fn(),
}));
vi.mock('@/lib/auth/session', () => ({ getSession: mocks.session }));
vi.mock('@/lib/billing/guard', () => ({ requireUnlockedWorkspace: mocks.billing }));
vi.mock('@/lib/buy/restock-preview-access', () => ({ requireRestockAccess: mocks.access }));
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve({ rpc: mocks.rpc }),
}));
vi.mock('@/lib/ordering/orders-load', () => ({ ensureRetailerVendor: mocks.seller }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  rateLimiters: { standard: {} },
}));
import { POST } from '../route';
const selected = {
  title: 'Blue cable pack of 12',
  brand: 'Acme',
  productUrl: 'https://www.walmart.com/ip/blue/12345678',
  packSize: 12,
  unit: 'each',
  packPrice: 24,
  shipping: null,
  targetItemId: null,
  confirmExisting: false,
};
const request = (body: unknown, origin = 'http://test') =>
  new Request('http://test/api/inventory', {
    method: 'POST',
    headers: { origin, host: 'test', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }) as NextRequest;
beforeEach(() => {
  vi.clearAllMocks();
  mocks.session.mockResolvedValue({ userId: 'operator', organizationId: 'tenant', role: 'owner' });
  mocks.billing.mockResolvedValue(null);
  mocks.access.mockResolvedValue(null);
  mocks.seller.mockResolvedValue({ id: 'seller', name: 'Walmart' });
  mocks.rpc.mockResolvedValue({ data: { id: 'item', display_name: selected.title }, error: null });
});
describe('selected listing through inventory API', () => {
  it('uses the authenticated protected writer and carries the exact identity, not search words', async () => {
    const result = await POST(request({ selectedProduct: selected }));
    expect(result.status).toBe(201);
    expect(mocks.rpc).toHaveBeenCalledWith('select_inventory_listing_v1', {
      p_input: { ...selected, version: 'selected-listing-v1', imageUrl: null, vendorId: 'seller' },
    });
    expect(await result.json()).toMatchObject({
      ok: true,
      data: { id: 'item', display_name: selected.title, vendorName: 'Walmart' },
    });
  });
  it.each([
    [
      'keeps an https photo',
      'https://i5.walmartimages.com/seo/blue-cable.jpg',
      'https://i5.walmartimages.com/seo/blue-cable.jpg',
    ],
    ['drops a plain-http photo', 'http://images.example.com/a.jpg', null],
    ['drops a script url', 'javascript:alert(1)', null],
  ])('%s from the listing (PM-520)', async (_label, imageUrl, expected) => {
    await POST(request({ selectedProduct: { ...selected, imageUrl } }));
    expect(mocks.rpc).toHaveBeenCalledWith('select_inventory_listing_v1', {
      p_input: expect.objectContaining({ imageUrl: expected }),
    });
  });
  it.each(['staff', 'anonymous', 'billing', 'restock', 'csrf'])(
    'preserves the %s gate before any write',
    async (gate) => {
      if (gate === 'staff') mocks.session.mockResolvedValue({ role: 'staff', userId: 'staff' });
      if (gate === 'anonymous') mocks.session.mockResolvedValue(null);
      if (gate === 'billing') mocks.billing.mockResolvedValue(new Response(null, { status: 402 }));
      if (gate === 'restock') mocks.access.mockResolvedValue(new Response(null, { status: 403 }));
      const result = await POST(
        request(
          { selectedProduct: selected },
          gate === 'csrf' ? 'http://evil.test' : 'http://test',
        ),
      );
      expect([401, 402, 403]).toContain(result.status);
      expect(mocks.rpc).not.toHaveBeenCalled();
      expect(mocks.seller).not.toHaveBeenCalled();
    },
  );
  it.each([
    { selectedProduct: { ...selected, packSize: null } },
    { selectedProduct: selected, quantity_on_hand: 24 },
    { selectedProduct: { ...selected, organizationId: 'foreign' } },
  ])('rejects unknown units and caller-supplied authority', async (body) => {
    expect((await POST(request(body))).status).toBe(422);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it('rejects a retired Target listing before resolving a seller or writing stock identity', async () => {
    const result = await POST(
      request({
        selectedProduct: { ...selected, productUrl: 'https://www.target.com/p/blue/-/A-12345678' },
      }),
    );
    expect(result.status).toBe(422);
    expect(mocks.seller).not.toHaveBeenCalled();
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
});
