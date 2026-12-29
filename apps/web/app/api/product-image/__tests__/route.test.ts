import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type * as PublicHttp from '@/lib/images/public-http';

const { getSessionMock } = vi.hoisted(() => ({ getSessionMock: vi.fn() }));

vi.mock('@/lib/auth/session', () => ({ getSession: getSessionMock }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: vi.fn().mockResolvedValue(null),
  rateLimiters: { productImage: {} },
}));
vi.mock('@/lib/images/public-http', async (importOriginal) => ({
  ...(await importOriginal<typeof PublicHttp>()),
  requestPublicUrl: (url: URL, init: unknown) => fetchMock(url.toString(), init),
}));

import { GET } from '../route';

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

function request(query: string) {
  return new NextRequest(`http://test/api/product-image${query}`);
}

// A constructed Response has url: '' — the route then resolves the og:image
// against the requested page URL, which is exactly what these tests want.
function htmlResponse(html: string) {
  return new Response(html, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
}

function imageResponse(bytes = 16) {
  const body = new Uint8Array(bytes);
  body.set([0xff, 0xd8, 0xff]);
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'image/jpeg' },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  getSessionMock.mockResolvedValue({ userId: 'user-1', organizationId: 'org-1' });
});

describe('GET /api/product-image', () => {
  it('serves the exact structured product photo late in a large retailer page', async () => {
    fetchMock
      .mockResolvedValueOnce(
        htmlResponse(
          ' '.repeat(250_000) +
            '<script type="application/ld+json">{"@type":"Product","image":"https://target.scene7.com/is/image/Target/exact-wipes"}</script>',
        ),
      )
      .mockResolvedValueOnce(imageResponse());
    const res = await GET(request('?url=https%3A%2F%2Fwww.target.com%2Fp%2Fwipes%2F-%2FA-12345'));
    expect(res.status).toBe(200);
    expect(fetchMock.mock.calls[1]![0]).toBe(
      'https://target.scene7.com/is/image/Target/exact-wipes',
    );
  });

  it('rejects oversized HTML without fetching a guessed image', async () => {
    fetchMock.mockResolvedValueOnce(htmlResponse(' '.repeat(2_000_001)));
    const res = await GET(
      request('?url=https%3A%2F%2Fwww.target.com%2Fp%2Foversized%2F-%2FA-98765'),
    );
    expect(res.status).toBe(404);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it('rejects a name-only request — the name-search fallback is gone (PM-466)', async () => {
    // The old `q` path searched Wikipedia for the product name and served the
    // top article's lead image: brand logos, places, sometimes people. If this
    // starts passing a name through again, that bug is back.
    const res = await GET(request('?q=Black+Soap'));
    expect(res.status).toBe(422);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects a request with no parameters at all', async () => {
    const res = await GET(request(''));
    expect(res.status).toBe(422);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('streams the product page og:image, and talks only to that page', async () => {
    fetchMock
      .mockResolvedValueOnce(
        htmlResponse('<meta property="og:image" content="https://img.walmart.com/p/1.jpg"/>'),
      )
      .mockResolvedValueOnce(imageResponse());

    const res = await GET(request('?url=https%3A%2F%2Fwww.walmart.com%2Fip%2Fgloves%2F1'));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/jpeg');

    // Every outbound request stays on the product's own hosts — a name search
    // (wikipedia.org or any other general-knowledge source) must never appear.
    const hosts = fetchMock.mock.calls.map((c) => new URL(c[0] as string).hostname);
    expect(hosts).toEqual(['www.walmart.com', 'img.walmart.com']);
  });

  it('treats a logo/share-banner og:image as no picture at all', async () => {
    fetchMock.mockResolvedValueOnce(
      htmlResponse(
        '<meta property="og:image" content="https://cdn.dove.com/brand/dove-logo.png"/>',
      ),
    );

    const res = await GET(request('?url=https%3A%2F%2Fwww.dove.com%2Fproducts%2Fsoap'));
    expect(res.status).toBe(404);
    // Only the page scrape happened; the logo was never fetched or served.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('404s when the product page exposes no og:image', async () => {
    fetchMock.mockResolvedValueOnce(htmlResponse('<html><body>js shell</body></html>'));

    const res = await GET(request('?url=https%3A%2F%2Fwww.target.com%2Fp%2Fx%2F-%2FA-2'));
    expect(res.status).toBe(404);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('requires a session', async () => {
    getSessionMock.mockResolvedValue(null);
    const res = await GET(request('?url=https%3A%2F%2Fwww.walmart.com%2Fip%2Fgloves%2F1'));
    expect(res.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
