import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { MOBILE_API_VERSION, MOBILE_API_VERSION_HEADER } from '@procuremate/shared-types';

const { getSession, checkRateLimit, loadProductImage } = vi.hoisted(() => ({
  getSession: vi.fn(),
  checkRateLimit: vi.fn(),
  loadProductImage: vi.fn(),
}));
vi.mock('@/lib/auth/session', () => ({ getSession }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit, rateLimiters: { productImage: {} } }));
vi.mock('@/lib/buy/product-image-load', () => ({ loadProductImage }));

import { GET as webGet } from '@/app/api/product-image/route';
import { GET as mobileGet } from '@/app/api/mobile/product-image/route';

const source = 'https://www.target.com/p/soap/-/A-12345678';
function request(mobile: boolean, query = `?url=${encodeURIComponent(source)}`) {
  return new NextRequest(`http://test/api/${mobile ? 'mobile/' : ''}product-image${query}`, {
    headers: mobile ? { [MOBILE_API_VERSION_HEADER]: String(MOBILE_API_VERSION) } : {},
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  getSession.mockResolvedValue({ userId: 'user-1', organizationId: 'org-1' });
  checkRateLimit.mockResolvedValue(null);
  loadProductImage.mockResolvedValue(null);
});

for (const [name, get, mobile] of [
  ['web', webGet, false],
  ['mobile', mobileGet, true],
] as const) {
  describe(`${name} product-photo HTTP shell`, () => {
    it('requires authentication before fetching', async () => {
      getSession.mockResolvedValue(null);
      expect((await get(request(mobile))).status).toBe(401);
      expect(loadProductImage).not.toHaveBeenCalled();
    });

    it('enforces the image rate limit before fetching', async () => {
      checkRateLimit.mockResolvedValue(new Response(null, { status: 429 }));
      expect((await get(request(mobile))).status).toBe(429);
      expect(loadProductImage).not.toHaveBeenCalled();
    });

    it('requires a product URL and preserves a clean image miss', async () => {
      expect((await get(request(mobile, ''))).status).toBe(422);
      expect(loadProductImage).not.toHaveBeenCalled();
      expect((await get(request(mobile))).status).toBe(404);
      expect(loadProductImage).toHaveBeenCalledWith(source);
    });

    it('returns the shared loader image bytes without a JSON wrapper', async () => {
      const image = new Response(new Uint8Array([1, 2, 3]), {
        headers: { 'content-type': 'image/jpeg' },
      });
      loadProductImage.mockResolvedValue(image);
      const response = await get(request(mobile));
      expect(response).toBe(image);
      expect(response.headers.get('content-type')).toBe('image/jpeg');
      expect(loadProductImage).toHaveBeenCalledWith(source);
    });
  });
}

it('rejects a mobile version mismatch before fetching', async () => {
  const req = request(true);
  req.headers.delete(MOBILE_API_VERSION_HEADER);
  const response = await mobileGet(req);
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ ok: false, error: { code: 'mobile_version' } });
  expect(loadProductImage).not.toHaveBeenCalled();
});
