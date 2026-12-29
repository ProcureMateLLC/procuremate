import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@tavily/core', () => ({
  tavily: vi.fn(() => ({
    search: vi.fn().mockResolvedValue({
      results: [
        {
          url: 'https://webstaurantstore.com/item/123',
          title: 'Dawn Professional Dish Soap 1 Gal',
          content: 'Price: $15.99 per gallon. Free shipping on orders over $99.',
        },
      ],
    }),
  })),
}));

describe('tavilySearch', () => {
  const origKey = process.env.TAVILY_API_KEY;

  beforeEach(() => {
    process.env.TAVILY_API_KEY = 'test-fake-key-for-unit-tests';
    vi.resetModules();
  });

  afterEach(() => {
    if (origKey == null) delete process.env.TAVILY_API_KEY;
    else process.env.TAVILY_API_KEY = origKey;
  });

  it('returns mapped results from Tavily', async () => {
    const { tavilySearch } = await import('../tavily');
    const results = await tavilySearch('Dawn dish soap 1 gal cheapest price');
    expect(results).toHaveLength(1);
    expect(results[0]!.url).toBe('https://webstaurantstore.com/item/123');
    expect(results[0]!.title).toBe('Dawn Professional Dish Soap 1 Gal');
    expect(results[0]!.content).toContain('$15.99');
  });

  it('returns an empty array when Tavily returns no results', async () => {
    const { tavily } = await import('@tavily/core');
    vi.mocked(tavily).mockReturnValueOnce({
      search: vi.fn().mockResolvedValue({ results: [] }),
    } as never);
    const { tavilySearch } = await import('../tavily');
    const results = await tavilySearch('obscure product with no results');
    expect(results).toEqual([]);
  });

  it('throws when TAVILY_API_KEY is not set', async () => {
    delete process.env.TAVILY_API_KEY;
    const { tavilySearch } = await import('../tavily');
    await expect(tavilySearch('test query')).rejects.toThrow('TAVILY_API_KEY');
  });

  it('throws "not configured" for a placeholder key — same as no key (PM-338)', async () => {
    // Required vars so getEnv()'s parse succeeds and the placeholder coercion
    // applies (instead of the raw-process.env dev fallback).
    const saved = process.env;
    process.env = {
      ...saved,
      NEXT_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
      NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-key-anon-key-anon-key',
      SUPABASE_SERVICE_ROLE_KEY: 'service-role-service-role-key',
      TAVILY_API_KEY: 'stub',
    };
    try {
      const { tavilySearch } = await import('../tavily');
      await expect(tavilySearch('test query')).rejects.toThrow('TAVILY_API_KEY not configured');
    } finally {
      process.env = saved;
    }
  });

  it('full-extracts product-page results in ONE batched extract call', async () => {
    const { tavily } = await import('@tavily/core');
    const extractMock = vi.fn().mockResolvedValue({
      results: [
        { url: 'https://a.com/product/1', rawContent: 'live page A. ' + 'pad '.repeat(60) },
        { url: 'https://b.com/item/2', rawContent: 'live page B. ' + 'pad '.repeat(60) },
      ],
    });
    vi.mocked(tavily).mockReturnValueOnce({
      search: vi.fn().mockResolvedValue({
        results: [
          { url: 'https://a.com/product/1', title: 'A', content: 'snippet A' },
          { url: 'https://b.com/item/2', title: 'B', content: 'snippet B' },
          { url: 'https://c.com/search?q=x', title: 'C', content: 'snippet C' },
        ],
      }),
      extract: extractMock,
    } as never);

    const { tavilySearch } = await import('../tavily');
    const results = await tavilySearch('query');

    // ONE extract round trip covering both product-page URLs.
    expect(extractMock).toHaveBeenCalledTimes(1);
    expect(extractMock.mock.calls[0]![0]).toEqual([
      'https://a.com/product/1',
      'https://b.com/item/2',
    ]);
    const byUrl = new Map(results.map((r) => [r.url, r]));
    expect(byUrl.get('https://a.com/product/1')!.content).toContain('live page A');
    expect(byUrl.get('https://a.com/product/1')!.fullyExtracted).toBe(true);
    expect(byUrl.get('https://b.com/item/2')!.fullyExtracted).toBe(true);
    // The category result keeps its snippet.
    expect(byUrl.get('https://c.com/search?q=x')!.content).toBe('snippet C');
    expect(byUrl.get('https://c.com/search?q=x')!.fullyExtracted).toBeUndefined();
  });

  it('retries a 429 with backoff and succeeds', async () => {
    const { tavily } = await import('@tavily/core');
    const search = vi
      .fn()
      .mockRejectedValueOnce(new Error('429 rate limit exceeded'))
      .mockResolvedValueOnce({
        results: [{ url: 'https://a.com/product/1', title: 'A', content: 'snippet' }],
      });
    vi.mocked(tavily).mockReturnValueOnce({ search } as never);

    const { tavilySearch } = await import('../tavily');
    const results = await tavilySearch('query');

    expect(search).toHaveBeenCalledTimes(2);
    expect(results[0]!.url).toBe('https://a.com/product/1');
  });

  it('gives up after retries are exhausted on a persistent 429', async () => {
    const { tavily } = await import('@tavily/core');
    const search = vi.fn().mockRejectedValue(new Error('429 rate limit exceeded'));
    vi.mocked(tavily).mockReturnValueOnce({ search } as never);

    const { tavilySearch } = await import('../tavily');
    await expect(tavilySearch('query')).rejects.toThrow('429');
    expect(search).toHaveBeenCalledTimes(3); // 1 attempt + 2 retries
  });

  it('converts a plan usage limit to UpstreamQuotaError without retrying', async () => {
    const { tavily } = await import('@tavily/core');
    const search = vi
      .fn()
      .mockRejectedValue(new Error('Your request exceeds your plan usage limit'));
    vi.mocked(tavily).mockReturnValueOnce({ search } as never);

    const { tavilySearch } = await import('../tavily');
    await expect(tavilySearch('query')).rejects.toMatchObject({
      name: 'UpstreamQuotaError',
      code: 'upstream_quota',
    });
    expect(search).toHaveBeenCalledTimes(1);
  });

  it('does not swallow a plan usage limit from search-result extraction', async () => {
    const { tavily } = await import('@tavily/core');
    const extract = vi
      .fn()
      .mockRejectedValue(new Error('Your request exceeds your plan usage limit'));
    vi.mocked(tavily).mockReturnValueOnce({
      search: vi.fn().mockResolvedValue({
        results: [{ url: 'https://a.com/product/1', title: 'A', content: 'snippet' }],
      }),
      extract,
    } as never);

    const { tavilySearch } = await import('../tavily');
    await expect(tavilySearch('query')).rejects.toMatchObject({
      name: 'UpstreamQuotaError',
      code: 'upstream_quota',
    });
    expect(extract).toHaveBeenCalledTimes(1);
  });

  it('does not try the second product-page query after a plan usage limit from search', async () => {
    const { tavily } = await import('@tavily/core');
    const search = vi
      .fn()
      .mockRejectedValue(new Error('Your request exceeds your plan usage limit'));
    vi.mocked(tavily).mockReturnValueOnce({ search } as never);

    const { tavilyFindProductPage } = await import('../tavily');
    await expect(tavilyFindProductPage('Black Beans', 'Vendor')).rejects.toMatchObject({
      name: 'UpstreamQuotaError',
      code: 'upstream_quota',
    });
    expect(search).toHaveBeenCalledTimes(1);
  });

  it('does not try the second product-page query after a plan usage limit from extraction', async () => {
    const { tavily } = await import('@tavily/core');
    const search = vi.fn().mockResolvedValue({
      results: [{ url: 'https://a.com/product/1', title: 'A', content: 'snippet' }],
    });
    const extract = vi
      .fn()
      .mockRejectedValue(new Error('Your request exceeds your plan usage limit'));
    vi.mocked(tavily).mockReturnValueOnce({ search, extract } as never);

    const { tavilyFindProductPage } = await import('../tavily');
    await expect(tavilyFindProductPage('Black Beans', 'Vendor')).rejects.toMatchObject({
      name: 'UpstreamQuotaError',
      code: 'upstream_quota',
    });
    expect(search).toHaveBeenCalledTimes(1);
    expect(extract).toHaveBeenCalledTimes(1);
  });

  it('keeps a category result paired with its own URL, not an embedded product link (#4)', async () => {
    const { tavily } = await import('@tavily/core');
    vi.mocked(tavily).mockReturnValueOnce({
      // Category/search result → triggers extract for fuller content.
      search: vi.fn().mockResolvedValue({
        results: [{ url: 'https://store.com/search?q=beans', title: 'Beans', content: 'snippet' }],
      }),
      // Extracted content embeds a product link, but we must NOT cite it against this page.
      extract: vi.fn().mockResolvedValue({
        results: [
          {
            rawContent:
              'See https://store.com/product/beans-1 for the item. ' + 'padding '.repeat(60),
          },
        ],
      }),
    } as never);

    const { tavilySearch } = await import('../tavily');
    const results = await tavilySearch('beans query');

    // URL stays the category page (matches the extracted content); embedded link is not promoted.
    expect(results[0]!.url).toBe('https://store.com/search?q=beans');
    expect(results[0]!.content).toContain('store.com/product/beans-1');
  });
});
