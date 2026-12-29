import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ItemToResearch } from '../compute';
import type * as TavilyModule from '../tavily';

vi.mock('@/lib/buy/product-image-load', () => ({
  resolveProductImage: vi.fn().mockResolvedValue(null),
}));
// Metering is a database write, not part of this pipeline unit test. Keep it
// isolated even when the runner has real or placeholder Supabase credentials.
vi.mock('@/lib/ai-credit/record', () => ({
  meterAiUsage: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../tavily', async (importOriginal) => {
  const actual = await importOriginal<typeof TavilyModule>();
  return {
    ...actual,
    tavilySearch: vi.fn(),
    tavilyFindProductPage: vi.fn().mockResolvedValue(null),
  };
});
vi.mock('@/lib/claude/client', () => ({ FAST_MODEL: 'claude-haiku-test', getAnthropic: vi.fn() }));

function makeItem(overrides: Partial<ItemToResearch> = {}): ItemToResearch {
  return {
    id: 'item-1',
    canonicalItemId: 'c-1',
    displayName: 'Dawn Professional Dish Soap 1 Gal',
    category: 'cleaning',
    identifiers: [],
    currentUnitPrice: 22.0,
    quantityOnHand: 5,
    ...overrides,
  };
}

describe('researchOfferWithClaude', () => {
  beforeEach(() => {
    process.env.ANTHROPIC_API_KEY = 'test-key';
    vi.resetModules();
    vi.clearAllMocks();
  });

  it('returns a ResearchedOffer with sourceUrl when the full pipeline succeeds', async () => {
    const { tavilySearch } = await import('../tavily');
    const { getAnthropic } = await import('@/lib/claude/client');
    const { meterAiUsage } = await import('@/lib/ai-credit/record');

    vi.mocked(tavilySearch).mockResolvedValue([
      {
        url: 'https://webstaurantstore.com/item/123',
        title: 'Dawn Professional Dish Soap 1 Gal',
        content: 'Unit price: $15.99. Free shipping on orders over $99.',
      },
    ]);

    const mockCreate = vi
      .fn()
      .mockResolvedValueOnce({
        content: [{ type: 'text', text: 'Dawn Professional dish soap 1 gal cheapest B2B price' }],
      })
      .mockResolvedValueOnce({
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              vendorName: 'WebstaurantStore',
              vendorWebsite: 'https://webstaurantstore.com',
              unitPrice: 15.99,
              packSize: 1,
              shipping: 0,
              taxesFees: null,
              sourceUrl: 'https://webstaurantstore.com/item/123',
              prevailingUnitPrice: 22.0,
              notes: null,
            }),
          },
        ],
      });

    vi.mocked(getAnthropic).mockReturnValue({ messages: { create: mockCreate } } as never);

    const { researchOfferWithClaude } = await import('../research');
    const result = await researchOfferWithClaude(makeItem(), { orgId: 'org-test' });

    expect(result).not.toBeNull();
    expect(result!.vendorName).toBe('WebstaurantStore');
    expect(result!.unitPrice).toBe(15.99);
    expect(result!.sourceUrl).toBe('https://webstaurantstore.com/item/123');
    expect(mockCreate).toHaveBeenCalledTimes(2);
    expect(meterAiUsage).toHaveBeenCalledTimes(2);
    expect(meterAiUsage).toHaveBeenCalledWith(
      { orgId: 'org-test' },
      'claude-haiku-test',
      'research',
      undefined,
    );
  });

  it('drops the offer when the sourceUrl is hallucinated and no product page corroborates it (#2)', async () => {
    const { tavilySearch } = await import('../tavily');
    const { getAnthropic } = await import('@/lib/claude/client');

    // Only a real (category) result exists; Claude invents a product-shaped URL.
    vi.mocked(tavilySearch).mockResolvedValue([
      { url: 'https://store.com/search?q=black+beans', title: 'Black beans', content: '$0.80/can' },
    ]);
    vi.mocked(getAnthropic).mockReturnValue({
      messages: {
        create: vi
          .fn()
          .mockResolvedValueOnce({ content: [{ type: 'text', text: 'black beans query' }] })
          // Persistent: the fallback-query attempt re-extracts and must fail the same way.
          .mockResolvedValue({
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  vendorName: 'Amazon',
                  vendorWebsite: 'amazon.com',
                  unitPrice: 0.8,
                  packSize: 1,
                  shipping: 0,
                  taxesFees: null,
                  sourceUrl: 'https://www.amazon.com/dp/B0HALLUCINATED',
                  prevailingUnitPrice: null,
                  notes: 'Black beans 15 oz — $0.80 per can',
                }),
              },
            ],
          }),
      },
    } as never);

    const { researchOfferWithClaude } = await import('../research');
    const result = await researchOfferWithClaude(makeItem(), { orgId: 'org-test' });

    // The cited URL was invented (not in the Tavily results) and the product-page
    // fallback found nothing to corroborate the price → drop rather than surface
    // an uncorroborated price (accuracy over coverage).
    expect(result).toBeNull();
  });

  it('drops the offer when product-page re-extraction cannot corroborate the price (#3)', async () => {
    const { tavilySearch, tavilyFindProductPage } = await import('../tavily');
    const { getAnthropic } = await import('@/lib/claude/client');

    // Real but category URL → fallback runs; fallback finds a page but re-extract is unparseable.
    vi.mocked(tavilySearch).mockResolvedValue([
      { url: 'https://store.com/c/black-beans', title: 'Black beans', content: '$0.80/can' },
    ]);
    vi.mocked(tavilyFindProductPage).mockResolvedValue({
      url: 'https://store.com/product/black-beans-1',
      title: 'Black Beans',
      content: 'price page',
    });
    vi.mocked(getAnthropic).mockReturnValue({
      messages: {
        create: vi
          .fn()
          .mockResolvedValueOnce({ content: [{ type: 'text', text: 'black beans query' }] })
          .mockResolvedValueOnce({
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  vendorName: 'Store',
                  vendorWebsite: 'store.com',
                  unitPrice: 0.8,
                  packSize: 1,
                  shipping: 0,
                  taxesFees: null,
                  sourceUrl: 'https://store.com/c/black-beans',
                  prevailingUnitPrice: null,
                  notes: 'Black Beans 15 oz — $0.80 per can',
                }),
              },
            ],
          })
          // Persistent: covers the re-extraction AND the fallback-query attempt.
          .mockResolvedValue({ content: [{ type: 'text', text: 'not valid json' }] }),
      },
    } as never);

    const { researchOfferWithClaude } = await import('../research');
    const result = await researchOfferWithClaude(makeItem(), { orgId: 'org-test' });

    // The original source was only a category page and the re-extraction was
    // unparseable, so nothing corroborates the price → drop it.
    expect(result).toBeNull();
  });

  it('returns null when Tavily finds no results', async () => {
    const { tavilySearch } = await import('../tavily');
    const { getAnthropic } = await import('@/lib/claude/client');

    vi.mocked(tavilySearch).mockResolvedValue([]);
    vi.mocked(getAnthropic).mockReturnValue({
      messages: {
        create: vi.fn().mockResolvedValueOnce({
          content: [{ type: 'text', text: 'Dawn dish soap cheapest price' }],
        }),
      },
    } as never);

    const { researchOfferWithClaude } = await import('../research');
    const result = await researchOfferWithClaude(makeItem(), { orgId: 'org-test' });

    expect(result).toBeNull();
  });

  it('returns null when Claude extraction returns the skip sentinel', async () => {
    const { tavilySearch } = await import('../tavily');
    const { getAnthropic } = await import('@/lib/claude/client');

    vi.mocked(tavilySearch).mockResolvedValue([
      { url: 'https://example.com', title: 'Unrelated product', content: 'Unrelated content' },
    ]);

    vi.mocked(getAnthropic).mockReturnValue({
      messages: {
        create: vi
          .fn()
          .mockResolvedValueOnce({ content: [{ type: 'text', text: 'search query here' }] })
          .mockResolvedValue({ content: [{ type: 'text', text: '{"vendorName":""}' }] }),
      },
    } as never);

    const { researchOfferWithClaude } = await import('../research');
    const result = await researchOfferWithClaude(makeItem(), { orgId: 'org-test' });
    expect(result).toBeNull();
  });

  it('returns null when Claude extraction returns malformed JSON', async () => {
    const { tavilySearch } = await import('../tavily');
    const { getAnthropic } = await import('@/lib/claude/client');

    vi.mocked(tavilySearch).mockResolvedValue([
      { url: 'https://example.com', title: 'Product', content: 'some content' },
    ]);

    vi.mocked(getAnthropic).mockReturnValue({
      messages: {
        create: vi
          .fn()
          .mockResolvedValueOnce({ content: [{ type: 'text', text: 'search query' }] })
          .mockResolvedValue({ content: [{ type: 'text', text: 'not valid json at all' }] }),
      },
    } as never);

    const { researchOfferWithClaude } = await import('../research');
    const result = await researchOfferWithClaude(makeItem(), { orgId: 'org-test' });
    expect(result).toBeNull();
  });

  it('fails on Tavily 429 instead of answering "none found"', async () => {
    const { tavilySearch } = await import('../tavily');
    const { getAnthropic } = await import('@/lib/claude/client');

    vi.mocked(tavilySearch).mockRejectedValue(new Error('429 rate limit exceeded'));
    vi.mocked(getAnthropic).mockReturnValue({
      messages: {
        create: vi.fn().mockResolvedValueOnce({
          content: [{ type: 'text', text: 'search query' }],
        }),
      },
    } as never);

    const { researchOfferWithClaude } = await import('../research');
    const { ResearchRateLimitedError } = await import('../pipeline');
    await expect(researchOfferWithClaude(makeItem(), { orgId: 'org-test' })).rejects.toBeInstanceOf(
      ResearchRateLimitedError,
    );
    expect(tavilySearch).toHaveBeenCalledTimes(1);
  });
});

describe('parseManyOffers', () => {
  it('parses a JSON array into one candidate per entry, deriving matchConfidence from booleans', async () => {
    const { parseManyOffers } = await import('../research');
    const offers = parseManyOffers(
      JSON.stringify([
        {
          vendorName: 'A',
          unitPrice: 1,
          sourceUrl: 'https://a.com/product/1',
          brandMatch: true,
          sizeMatch: true,
          variantMatch: true,
        },
        {
          vendorName: 'B',
          unitPrice: 2,
          sourceUrl: 'https://b.com/product/2',
          brandMatch: false,
          sizeMatch: true,
          variantMatch: true,
        },
      ]),
    );
    expect(offers).toHaveLength(2);
    expect(offers[0]!.matchConfidence).toBe(1);
    expect(offers[1]!.matchConfidence).toBe(0.6);
  });

  it('drops malformed entries but keeps valid ones', async () => {
    const { parseManyOffers } = await import('../research');
    const offers = parseManyOffers(
      JSON.stringify([
        { vendorName: '', unitPrice: 1 },
        { vendorName: 'Valid', unitPrice: 2 },
        { vendorName: 'NoPrice' },
      ]),
    );
    expect(offers.map((o) => o.vendorName)).toEqual(['Valid']);
  });

  it('parses the legacy single-object form as an array of one (no booleans → no confidence)', async () => {
    const { parseManyOffers } = await import('../research');
    const offers = parseManyOffers(JSON.stringify({ vendorName: 'Legacy', unitPrice: 3 }));
    expect(offers).toHaveLength(1);
    expect(offers[0]!.matchConfidence).toBeUndefined();
  });

  it('returns empty for [] and for non-JSON', async () => {
    const { parseManyOffers } = await import('../research');
    expect(parseManyOffers('[]')).toEqual([]);
    expect(parseManyOffers('no json here')).toEqual([]);
  });
});
