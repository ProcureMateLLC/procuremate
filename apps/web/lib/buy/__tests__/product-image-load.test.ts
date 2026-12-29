import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ProductImageLoad from '../product-image-load';
import type * as PublicHttp from '@/lib/images/public-http';

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
// Socket/DNS enforcement is tested at public-http; keep the real URL guard and
// exercise the loader's redirect, metadata, body and content handling here.
vi.mock('@/lib/images/public-http', async (importOriginal) => ({
  ...(await importOriginal<typeof PublicHttp>()),
  requestPublicUrl: (url: URL, init: unknown) => fetchMock(url.toString(), init),
}));

let mod: typeof ProductImageLoad;

/**
 * A constructed Response reports `url: ''`, so the loader falls back to the URL
 * it asked for when resolving relative metadata — which is what most of these
 * tests want. `withUrl` covers the other case.
 */
function htmlResponse(body: string, contentType = 'text/html; charset=utf-8') {
  return new Response(body, { status: 200, headers: { 'content-type': contentType } });
}

/** A page served with no content-type header at all (bytes, not a string body). */
function untypedResponse(body: string) {
  return new Response(new TextEncoder().encode(body), { status: 200 });
}

function redirect(location: string | null, status = 302) {
  return new Response(null, { status, headers: location ? { location } : {} });
}

function imageResponse(size = 8, contentType = 'image/jpeg') {
  const bytes = new Uint8Array(size);
  bytes.set(
    contentType === 'image/png'
      ? [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
      : [0xff, 0xd8, 0xff],
  );
  return new Response(bytes, {
    status: 200,
    headers: { 'content-type': contentType },
  });
}

/** A page that sends its first chunk and then never finishes. */
function stalledResponse() {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('<html><head>'));
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/html' } });
}

/** A page whose connection drops part-way through the body. */
function brokenResponse() {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('<html><head>'));
      controller.error(new Error('ECONNRESET'));
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/html' } });
}

/** Stand in for a response that reports the URL it actually came from. */
function withUrl(res: Response, url: string): Response {
  Object.defineProperty(res, 'url', { value: url });
  return res;
}

const ogPage = (image: string) => `<meta property="og:image" content="${image}"/>`;

const productPage = (image: string) =>
  `<script type="application/ld+json">${JSON.stringify({ '@type': 'Product', image })}</script>`;

/** Read the init object a given fetch call was made with. */
function initOf(call: number) {
  return fetchMock.mock.calls[call]![1] as { headers: Record<string, string>; redirect: string };
}

const urlsOf = () => fetchMock.mock.calls.map((c) => c[0] as string);

/** Answer every request with a fresh Response — a body can only be read once. */
const alwaysRespond = (build: () => Response) =>
  fetchMock.mockImplementation(() => Promise.resolve(build()));

beforeEach(async () => {
  vi.clearAllMocks();
  // The resolve cache and the in-flight map live at module scope; a fresh module
  // per test keeps one test's caching from deciding another's outcome.
  vi.resetModules();
  mod = await import('../product-image-load');
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('resolveProductImage — cache and coalescing', () => {
  it('scrapes a product page once and serves every later card from the cache', async () => {
    const url = 'https://www.target.com/p/wipes/-/A-1';
    alwaysRespond(() => htmlResponse(productPage('https://target.scene7.com/exact.jpg')));

    expect(await mod.resolveProductImage(url)).toBe('https://target.scene7.com/exact.jpg');
    expect(await mod.resolveProductImage(url)).toBe('https://target.scene7.com/exact.jpg');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('coalesces a board-load burst for one item into a single scrape', async () => {
    // A whole board of cards asks at once; the second caller must join the
    // first request rather than start a second scrape of the same page.
    let release!: (res: Response) => void;
    fetchMock.mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        release = resolve;
      }),
    );

    const first = mod.resolveProductImage('https://shop.example/p/1');
    const second = mod.resolveProductImage('https://shop.example/p/1');
    release(htmlResponse(ogPage('https://cdn.example/exact.jpg')));

    expect(await first).toBe('https://cdn.example/exact.jpg');
    expect(await second).toBe('https://cdn.example/exact.jpg');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('re-checks a miss after ten minutes but keeps a hit for hours', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const miss = 'https://shop.example/p/no-photo';
    const hit = 'https://shop.example/p/photo';
    fetchMock.mockImplementation((target: string) =>
      Promise.resolve(
        target === miss
          ? htmlResponse('<html><body>js shell</body></html>')
          : htmlResponse(ogPage('https://cdn.example/exact.jpg')),
      ),
    );

    expect(await mod.resolveProductImage(miss)).toBeNull();
    expect(await mod.resolveProductImage(hit)).toBe('https://cdn.example/exact.jpg');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Nine minutes on: both are still cached.
    clock.mockReturnValue(1_000_000 + 9 * 60_000);
    expect(await mod.resolveProductImage(miss)).toBeNull();
    expect(await mod.resolveProductImage(hit)).toBe('https://cdn.example/exact.jpg');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Eleven minutes on: the miss expires so a newly-added photo surfaces soon,
    // while the hit rides its six-hour TTL.
    clock.mockReturnValue(1_000_000 + 11 * 60_000);
    expect(await mod.resolveProductImage(miss)).toBeNull();
    expect(await mod.resolveProductImage(hit)).toBe('https://cdn.example/exact.jpg');
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // Past six hours the hit is re-scraped too.
    clock.mockReturnValue(1_000_000 + 6 * 60 * 60_000 + 60_000);
    expect(await mod.resolveProductImage(hit)).toBe('https://cdn.example/exact.jpg');
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('turns a thrown resolve into a cached miss instead of rejecting the burst', async () => {
    // A malformed Location header makes `new URL(loc, base)` throw mid-redirect.
    // That must land as a clean miss: a rejection here fans out as a 500 to
    // every coalesced caller, and would be retried on every card render.
    fetchMock.mockResolvedValue(redirect('http://['));

    await expect(mod.resolveProductImage('https://shop.example/p/broken')).resolves.toBeNull();
    await expect(mod.resolveProductImage('https://shop.example/p/broken')).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('evicts the oldest entry once the cache is full', async () => {
    const url = 'https://shop.example/p/first';
    alwaysRespond(() => htmlResponse(ogPage('https://cdn.example/exact.jpg')));
    expect(await mod.resolveProductImage(url)).toBe('https://cdn.example/exact.jpg');

    // Fill the remaining 999 slots with guard-rejected keys — no fetch, no DNS.
    for (let i = 0; i < 999; i++) {
      expect(await mod.resolveProductImage(`https://192.168.0.1/p?i=${i}`)).toBeNull();
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // The 1001st entry pushes the first one out, so it has to be scraped again.
    expect(await mod.resolveProductImage('https://192.168.0.1/p?overflow')).toBeNull();
    expect(await mod.resolveProductImage(url)).toBe('https://cdn.example/exact.jpg');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('resolveProductImage — SSRF guard', () => {
  it('refuses non-http schemes, unparseable input and internal hosts before connecting', async () => {
    const refused = [
      'ftp://shop.example/p/1',
      'not a url',
      'http://localhost/p',
      'https://printer.local/p',
      'https://vault.internal/p',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://169.254.169.254/latest/meta-data/',
      'http://127.0.0.1/p',
      'http://0.0.0.0/p',
      'http://10.1.2.3/p',
      'http://192.168.0.5/p',
      'http://172.16.0.1/p',
      'http://172.31.255.1/p',
      'http://[::1]/p',
      'http://[::]/p',
      'http://[fd00::1]/p',
      'http://[fe80::1]/p',
    ];
    for (const raw of refused) {
      expect(await mod.resolveProductImage(raw)).toBeNull();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('still allows the public ranges that neighbour the blocked ones', async () => {
    alwaysRespond(() => htmlResponse(ogPage('https://cdn.example/exact.jpg')));
    // 172.15/172.32 sit either side of the private 172.16–172.31 block, and
    // 11.x/128.x are the digits after the blocked 10.x/127.x prefixes.
    const allowed = [
      'http://172.15.0.1/p',
      'http://172.32.0.1/p',
      'http://11.0.0.1/p',
      'http://128.0.0.1/p',
    ];
    for (const raw of allowed) {
      expect(await mod.resolveProductImage(raw)).toBe('https://cdn.example/exact.jpg');
    }
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});

describe('resolveProductImage — page response handling', () => {
  it('returns nothing when the page request fails outright', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNRESET'));
    expect(await mod.resolveProductImage('https://shop.example/p/1')).toBeNull();
  });

  it('returns nothing when the page 404s', async () => {
    fetchMock.mockResolvedValue(new Response('gone', { status: 404 }));
    expect(await mod.resolveProductImage('https://shop.example/p/1')).toBeNull();
  });

  it('does not parse a response that is not HTML', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ image: 'https://cdn.example/exact.jpg' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    expect(await mod.resolveProductImage('https://shop.example/p/1')).toBeNull();
  });

  it('still parses a page served with no content-type header', async () => {
    fetchMock.mockResolvedValue(untypedResponse(ogPage('https://cdn.example/exact.jpg')));
    expect(await mod.resolveProductImage('https://shop.example/p/1')).toBe(
      'https://cdn.example/exact.jpg',
    );
  });

  it('resolves a relative og:image against the URL the response came from', async () => {
    fetchMock.mockResolvedValue(
      withUrl(htmlResponse(ogPage('/img/exact.jpg')), 'https://cdn-shop.example/us/p/1'),
    );
    expect(await mod.resolveProductImage('https://shop.example/p/1')).toBe(
      'https://cdn-shop.example/img/exact.jpg',
    );
  });
});

describe('resolveProductImage — hung and broken connections', () => {
  it('abandons a retailer that never answers rather than holding the render open', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(
      (_url: string, init: { signal: AbortSignal }) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );

    const pending = mod.resolveProductImage('https://slow.example/p/1');
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(pending).resolves.toBeNull();
  });

  it('abandons a body that stalls part-way through', async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValue(stalledResponse());

    const pending = mod.resolveProductImage('https://slow.example/p/2');
    await vi.advanceTimersByTimeAsync(5_000);
    // The half-read HTML is discarded, not parsed for whatever image it happened
    // to contain before the stream went quiet.
    await expect(pending).resolves.toBeNull();
  });

  it('treats a connection that drops mid-body as a miss, not a crash', async () => {
    // A mid-body read error must not escape resolveImageUrl: it would fan out as
    // a 500 to every coalesced caller instead of a clean icon fallback.
    fetchMock.mockResolvedValue(brokenResponse());
    await expect(mod.resolveProductImage('https://shop.example/p/reset')).resolves.toBeNull();
  });
});

describe('resolveProductImage — redirects', () => {
  it('re-validates each hop and scrapes the page it lands on', async () => {
    fetchMock
      .mockResolvedValueOnce(redirect('https://www.shop.example/p/1', 301))
      .mockResolvedValueOnce(htmlResponse(ogPage('https://cdn.example/exact.jpg')));

    expect(await mod.resolveProductImage('https://shop.example/p/1')).toBe(
      'https://cdn.example/exact.jpg',
    );
    expect(urlsOf()).toEqual(['https://shop.example/p/1', 'https://www.shop.example/p/1']);
  });

  it('refuses a redirect that points at the metadata service', async () => {
    fetchMock.mockResolvedValueOnce(redirect('http://169.254.169.254/latest/meta-data/'));
    expect(await mod.resolveProductImage('https://shop.example/p/1')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('treats a 3xx with no Location header as the final response', async () => {
    fetchMock.mockResolvedValueOnce(redirect(null));
    expect(await mod.resolveProductImage('https://shop.example/p/1')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('gives up rather than following a redirect chain forever', async () => {
    let hop = 0;
    fetchMock.mockImplementation(() => Promise.resolve(redirect(`https://hop${++hop}.example/p`)));
    expect(await mod.resolveProductImage('https://hop0.example/p')).toBeNull();
    // The initial request plus MAX_REDIRECTS hops, then it stops.
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });
});

describe('loadProductImage', () => {
  it.each(['image/svg+xml', 'image/png', 'image/jpeg'])(
    'refuses executable SVG bytes even when the server labels them %s',
    async (contentType) => {
      fetchMock
        .mockResolvedValueOnce(htmlResponse(ogPage('https://evil.example/photo')))
        .mockResolvedValueOnce(
          new Response('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', {
            headers: { 'content-type': contentType },
          }),
        );
      expect(await mod.loadProductImage('https://shop.example/p/svg')).toBeNull();
    },
  );

  it('refuses a direct SVG catalogue image', async () => {
    alwaysRespond(
      () =>
        new Response('<svg onload="alert(1)"/>', {
          headers: { 'content-type': 'image/svg+xml' },
        }),
    );
    expect(await mod.loadProductImage('https://evil.example/photo.svg')).toBeNull();
  });

  it.each(['http://[::ffff:127.0.0.1]/photo', 'http://[::ffff:a9fe:a9fe]/photo'])(
    'blocks mapped internal addresses in metadata and both redirect stages: %s',
    async (internal) => {
      fetchMock.mockResolvedValueOnce(htmlResponse(ogPage(internal)));
      expect(await mod.loadProductImage('https://shop.example/p/meta')).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      fetchMock.mockClear();
      fetchMock.mockResolvedValueOnce(redirect(internal));
      expect(await mod.loadProductImage('https://shop.example/p/redirect')).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      fetchMock.mockClear();
      fetchMock
        .mockResolvedValueOnce(htmlResponse(ogPage('https://cdn.example/photo')))
        .mockResolvedValueOnce(redirect(internal));
      expect(await mod.loadProductImage('https://shop.example/p/image-redirect')).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );

  it('retains a direct raster catalogue image and normalizes MIME parameters', async () => {
    fetchMock.mockResolvedValueOnce(imageResponse());
    fetchMock.mockResolvedValueOnce(imageResponse(8, 'image/jpeg; charset=binary'));
    const response = await mod.loadProductImage('https://cdn.example/direct.jpg');
    expect(response?.status).toBe(200);
    expect(response?.headers.get('content-type')).toBe('image/jpeg');
  });

  it('streams the retailer photo with a day-long cache header', async () => {
    fetchMock
      .mockResolvedValueOnce(htmlResponse(ogPage('https://img.walmart.com/p/1.jpg')))
      .mockResolvedValueOnce(imageResponse(24, 'image/png'));

    const res = await mod.loadProductImage('https://www.walmart.com/ip/gloves/1');
    expect(res?.status).toBe(200);
    expect(res?.headers.get('content-type')).toBe('image/png');
    expect(res?.headers.get('cache-control')).toBe('private, max-age=86400');
    expect(res?.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(res?.headers.get('x-content-type-options')).toBe('nosniff');
    expect((await res!.arrayBuffer()).byteLength).toBe(24);
  });

  it("sends the product page's origin as the referer for hotlink-protected images", async () => {
    fetchMock
      .mockResolvedValueOnce(htmlResponse(ogPage('https://img.walmart.com/p/1.jpg')))
      .mockResolvedValueOnce(imageResponse());

    await mod.loadProductImage('https://www.walmart.com/ip/gloves/1?variant=2');
    expect(initOf(1).headers.referer).toBe('https://www.walmart.com');
    expect(initOf(1).headers.accept).toBe('image/*');
  });

  it('serves nothing when the page exposes no product photo', async () => {
    fetchMock.mockResolvedValueOnce(htmlResponse('<html><body>js shell</body></html>'));
    expect(await mod.loadProductImage('https://shop.example/p/1')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refuses an image URL that points back inside the network', async () => {
    // The page is public but names an internal image host; the guard runs again
    // on the image URL, so the second request never happens.
    fetchMock.mockResolvedValueOnce(htmlResponse(ogPage('http://169.254.169.254/latest.jpg')));
    expect(await mod.loadProductImage('https://shop.example/p/1')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refuses a response that is not actually an image', async () => {
    fetchMock
      .mockResolvedValueOnce(htmlResponse(ogPage('https://cdn.example/exact.jpg')))
      .mockResolvedValueOnce(htmlResponse('<html>bot check</html>'));
    expect(await mod.loadProductImage('https://shop.example/p/1')).toBeNull();
  });

  it('refuses an image response that carries no body', async () => {
    fetchMock
      .mockResolvedValueOnce(htmlResponse(ogPage('https://cdn.example/exact.jpg')))
      .mockResolvedValueOnce(
        new Response(null, { status: 200, headers: { 'content-type': 'image/jpeg' } }),
      );
    expect(await mod.loadProductImage('https://shop.example/p/1')).toBeNull();
  });

  it('refuses an image over the 6MB cap instead of buffering it', async () => {
    fetchMock
      .mockResolvedValueOnce(htmlResponse(ogPage('https://cdn.example/exact.jpg')))
      .mockResolvedValueOnce(imageResponse(6_000_001));
    expect(await mod.loadProductImage('https://shop.example/p/1')).toBeNull();
  });

  it('serves an image the cache already resolved without re-scraping the page', async () => {
    fetchMock
      .mockResolvedValueOnce(htmlResponse(ogPage('https://cdn.example/exact.jpg')))
      .mockImplementation(() => Promise.resolve(imageResponse()));

    expect((await mod.loadProductImage('https://shop.example/p/1'))?.status).toBe(200);
    expect((await mod.loadProductImage('https://shop.example/p/1'))?.status).toBe(200);
    // Page, image, image — the second render skipped the scrape.
    expect(urlsOf()).toEqual([
      'https://shop.example/p/1',
      'https://cdn.example/exact.jpg',
      'https://cdn.example/exact.jpg',
    ]);
  });
});
