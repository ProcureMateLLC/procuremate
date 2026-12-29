vi.mock('@/lib/buy/product-image-load', () => ({
  resolveProductImage: vi.fn().mockResolvedValue(null),
}));
// Metering writes to Supabase; orchestration tests must not depend on its network.
vi.mock('@/lib/ai-credit/record', () => ({
  meterAiUsage: vi.fn().mockResolvedValue(undefined),
}));
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ItemToResearch, ResearchedOffer } from '../compute';
import type * as TavilyModule from '../tavily';

vi.mock('../tavily', async (importOriginal) => {
  const actual = await importOriginal<typeof TavilyModule>();
  return {
    ...actual,
    tavilySearch: vi.fn(),
    tavilyFindProductPage: vi.fn().mockResolvedValue(null),
  };
});
vi.mock('@/lib/claude/client', () => ({ FAST_MODEL: 'claude-haiku-test', getAnthropic: vi.fn() }));

import {
  confidenceFromMatch,
  confidenceFromEquivalence,
  parseSizeTokens,
  sizesConflict,
  selectCandidates,
  normalizeUrl,
} from '../pipeline';

function offer(overrides: Partial<ResearchedOffer> = {}): ResearchedOffer {
  return {
    vendorName: 'Vendor',
    unitPrice: 1,
    packSize: 1,
    shipping: 0,
    sourceUrl: 'https://store.com/product/x',
    ...overrides,
  };
}

describe('confidenceFromMatch', () => {
  it('is undefined when no boolean was emitted (legacy single-offer extractions)', () => {
    expect(confidenceFromMatch({})).toBeUndefined();
  });

  it('scores all-true 1.0 and weights brand/size over variant', () => {
    expect(confidenceFromMatch({ brandMatch: true, sizeMatch: true, variantMatch: true })).toBe(1);
    expect(confidenceFromMatch({ brandMatch: true, sizeMatch: true, variantMatch: false })).toBe(
      0.8,
    );
    expect(confidenceFromMatch({ brandMatch: false, sizeMatch: true, variantMatch: true })).toBe(
      0.6,
    );
    expect(confidenceFromMatch({ brandMatch: false, sizeMatch: false, variantMatch: true })).toBe(
      0.2,
    );
  });

  it('treats a missing boolean as true (only explicit false counts against)', () => {
    expect(confidenceFromMatch({ brandMatch: true })).toBe(1);
  });
});

describe('confidenceFromEquivalence', () => {
  it('is undefined when no boolean was emitted', () => {
    expect(confidenceFromEquivalence({})).toBeUndefined();
  });

  it('fails a non-functional substitute outright', () => {
    expect(confidenceFromEquivalence({ functionMatch: false, comparableSize: true })).toBe(0);
  });

  it('scores below threshold when sizes are not comparable', () => {
    expect(confidenceFromEquivalence({ functionMatch: true, comparableSize: false })).toBe(0.5);
    expect(confidenceFromEquivalence({ functionMatch: true, comparableSize: true })).toBe(1);
  });
});

describe('parseSizeTokens / sizesConflict', () => {
  it('parses common size tokens including decimals and pack-of forms', () => {
    const tokens = parseSizeTokens('Kirkland Water 16.9 oz, pack of 40');
    expect(tokens.get('oz')).toBe(16.9);
    expect(tokens.get('ct')).toBe(40);
  });

  it('flags an exact-mode conflict on a different size of the same unit', () => {
    expect(sizesConflict('Black Beans 15 oz', 'Black Beans 29 oz can', 'exact')).toBe(true);
    expect(sizesConflict('Black Beans 15 oz', 'Black Beans 15 oz can', 'exact')).toBe(false);
  });

  it('never conflicts when either side declares no size or units differ', () => {
    expect(sizesConflict('Nitrile Exam Gloves M', '100 ct box', 'exact')).toBe(false);
    expect(sizesConflict('Dish Soap 1 gal', 'Dish Soap 15 oz', 'exact')).toBe(false);
  });

  it('tolerates comparable sizes in equivalent mode, drops order-of-magnitude gaps', () => {
    expect(sizesConflict('Paper Towels 6 rolls', 'Paper Towels 8 rolls', 'equivalent')).toBe(false);
    expect(sizesConflict('Paper Towels 6 rolls', 'Paper Towels 24 rolls', 'equivalent')).toBe(true);
  });
});

describe('normalizeUrl', () => {
  it('ignores query strings, fragments, trailing slashes, and case', () => {
    expect(normalizeUrl('https://www.Amazon.com/dp/B0X?th=1#reviews')).toBe(
      'https://www.amazon.com/dp/b0x',
    );
    expect(normalizeUrl('https://www.amazon.com/dp/B0X/')).toBe('https://www.amazon.com/dp/b0x');
  });
});

describe('selectCandidates', () => {
  const baseOpts = { requestedName: 'Black Beans 15 oz', sizeMode: 'exact' as const };

  it('ranks survivors by landed per-unit cost, cheapest first', () => {
    const ranked = selectCandidates(
      [
        offer({ vendorName: 'A', unitPrice: 5 }),
        offer({ vendorName: 'B', unitPrice: 3 }),
        offer({ vendorName: 'C', unitPrice: 4 }),
      ],
      baseOpts,
    );
    expect(ranked.map((o) => o.vendorName)).toEqual(['B', 'C', 'A']);
  });

  it('substitutes the conservative shipping estimate when shipping is null (matches engine math)', () => {
    // A: $1.00 + $5 estimated shipping = $6 landed; B: $5.50 + $0 = $5.50 → B wins.
    const ranked = selectCandidates(
      [
        offer({ vendorName: 'A', unitPrice: 1, shipping: null }),
        offer({ vendorName: 'B', unitPrice: 5.5, shipping: 0 }),
      ],
      { ...baseOpts, baselineUnitPrice: 10 },
    );
    expect(ranked[0]!.vendorName).toBe('B');
  });

  it('drops a low-confidence candidate even when it is the cheapest', () => {
    const ranked = selectCandidates(
      [
        offer({ vendorName: 'WrongBrand', unitPrice: 2, matchConfidence: 0.2 }),
        offer({ vendorName: 'Right', unitPrice: 4, matchConfidence: 1 }),
      ],
      baseOpts,
    );
    expect(ranked.map((o) => o.vendorName)).toEqual(['Right']);
  });

  it('returns empty when every candidate is below the threshold', () => {
    const ranked = selectCandidates(
      [
        offer({ unitPrice: 2, matchConfidence: 0.6 }),
        offer({ unitPrice: 4, matchConfidence: 0.2 }),
      ],
      baseOpts,
    );
    expect(ranked).toEqual([]);
  });

  it('passes candidates without a confidence (legacy extractions)', () => {
    const ranked = selectCandidates([offer({ unitPrice: 2 })], baseOpts);
    expect(ranked).toHaveLength(1);
  });

  it('drops a size-conflicting candidate regardless of confidence', () => {
    const ranked = selectCandidates(
      [
        offer({
          vendorName: 'WrongSize',
          unitPrice: 1,
          productName: 'Black Beans 29 oz',
          matchConfidence: 1,
        }),
        offer({ vendorName: 'Right', unitPrice: 2, productName: 'Black Beans 15 oz' }),
      ],
      baseOpts,
    );
    expect(ranked.map((o) => o.vendorName)).toEqual(['Right']);
  });

  it('drops a low-outlier price (likely unit/pack extraction error) under "cheapest wins"', () => {
    const ranked = selectCandidates(
      [
        offer({ vendorName: 'Error', unitPrice: 0.1 }),
        offer({ vendorName: 'A', unitPrice: 1.0 }),
        offer({ vendorName: 'B', unitPrice: 1.1 }),
      ],
      baseOpts,
    );
    expect(ranked.map((o) => o.vendorName)).toEqual(['A', 'B']);
  });

  it('exempts a full-extracted, verified page from the low-outlier guard', () => {
    const ranked = selectCandidates(
      [
        offer({ vendorName: 'RealDeal', unitPrice: 0.1, sourceUrl: 'https://store.com/product/x' }),
        offer({ vendorName: 'A', unitPrice: 1.0, sourceUrl: 'https://store.com/product/a' }),
        offer({ vendorName: 'B', unitPrice: 1.1, sourceUrl: 'https://store.com/product/b' }),
      ],
      { ...baseOpts, fullyExtractedUrls: new Set(['https://store.com/product/x']) },
    );
    expect(ranked[0]!.vendorName).toBe('RealDeal');
  });

  it('uses the baseline price as the outlier reference when only two survive', () => {
    const ranked = selectCandidates(
      [offer({ vendorName: 'Error', unitPrice: 0.5 }), offer({ vendorName: 'A', unitPrice: 8 })],
      { ...baseOpts, baselineUnitPrice: 10 },
    );
    expect(ranked.map((o) => o.vendorName)).toEqual(['A']);
  });

  it('drops candidates with no usable price or vendor', () => {
    const ranked = selectCandidates(
      [offer({ unitPrice: Number.NaN }), offer({ unitPrice: -1 }), offer({ vendorName: '  ' })],
      baseOpts,
    );
    expect(ranked).toEqual([]);
  });
});

// --- Orchestration: multi-candidate flow through researchOfferWithClaude -----

function makeItem(overrides: Partial<ItemToResearch> = {}): ItemToResearch {
  return {
    id: 'item-1',
    canonicalItemId: 'c-1',
    displayName: 'Black Beans 15 oz',
    category: 'food',
    identifiers: [],
    currentUnitPrice: 5.0,
    quantityOnHand: 5,
    ...overrides,
  };
}

function candidateJson(
  vendorName: string,
  unitPrice: number,
  sourceUrl: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    vendorName,
    vendorWebsite: null,
    unitPrice,
    packSize: 1,
    shipping: 0,
    taxesFees: null,
    sourceUrl,
    prevailingUnitPrice: null,
    productName: 'Black Beans 15 oz',
    notes: `Black Beans 15 oz — $${unitPrice} per can`,
    brandMatch: true,
    sizeMatch: true,
    variantMatch: true,
    ...extra,
  };
}

describe('multi-candidate research orchestration', () => {
  beforeEach(() => {
    process.env.ANTHROPIC_API_KEY = 'test-key';
    vi.resetModules();
    vi.resetAllMocks();
  });

  it('drops an invented runner-up URL even beside a valid winning offer', async () => {
    const { tavilySearch } = await import('../tavily');
    const { getAnthropic } = await import('@/lib/claude/client');
    vi.mocked(tavilySearch).mockResolvedValue([
      { url: 'https://a.com/product/1', title: 'A', content: '$3' },
      { url: 'https://b.com/product/2', title: 'B', content: '$5' },
    ]);
    vi.mocked(getAnthropic).mockReturnValue({
      messages: {
        create: vi
          .fn()
          .mockResolvedValueOnce({ content: [{ type: 'text', text: 'beans price' }] })
          .mockResolvedValueOnce({
            content: [
              {
                type: 'text',
                text: JSON.stringify([
                  candidateJson('A', 3, 'https://a.com/product/1'),
                  candidateJson('Injected', 4, 'https://outside.example/product/stolen'),
                  candidateJson('B', 5, 'https://b.com/product/2'),
                ]),
              },
            ],
          }),
      },
    } as never);
    const { researchOfferWithClaude } = await import('../research');
    const result = await researchOfferWithClaude(makeItem(), { orgId: 'org-test' });
    expect(result?.sourceUrl).toBe('https://a.com/product/1');
    expect(result?.alternates?.map((offer) => offer.sourceUrl)).toEqual([
      'https://b.com/product/2',
    ]);
  });

  it('picks the cheapest valid candidate and carries the rest as ranked alternates', async () => {
    const { tavilySearch } = await import('../tavily');
    const { getAnthropic } = await import('@/lib/claude/client');

    vi.mocked(tavilySearch).mockResolvedValue([
      { url: 'https://a.com/product/1', title: 'A', content: '$5' },
      { url: 'https://b.com/product/2', title: 'B', content: '$3' },
      { url: 'https://c.com/product/3', title: 'C', content: '$4' },
    ]);
    const mockCreate = vi
      .fn()
      .mockResolvedValueOnce({ content: [{ type: 'text', text: 'black beans 15 oz price' }] })
      .mockResolvedValueOnce({
        content: [
          {
            type: 'text',
            text: JSON.stringify([
              candidateJson('VendorA', 5, 'https://a.com/product/1'),
              candidateJson('VendorB', 3, 'https://b.com/product/2'),
              candidateJson('VendorC', 4, 'https://c.com/product/3'),
            ]),
          },
        ],
      });
    vi.mocked(getAnthropic).mockReturnValue({ messages: { create: mockCreate } } as never);

    const { researchOfferWithClaude } = await import('../research');
    const result = await researchOfferWithClaude(makeItem(), { orgId: 'org-test' });

    expect(result).not.toBeNull();
    expect(result!.vendorName).toBe('VendorB');
    expect(result!.unitPrice).toBe(3);
    expect(result!.alternates?.map((a) => a.vendorName)).toEqual(['VendorC', 'VendorA']);
    // One query-gen call + ONE extraction call covering all three results.
    expect(mockCreate).toHaveBeenCalledTimes(2);
  });

  it('filters a cheapest-but-wrong-brand candidate via the confidence threshold', async () => {
    const { tavilySearch } = await import('../tavily');
    const { getAnthropic } = await import('@/lib/claude/client');

    vi.mocked(tavilySearch).mockResolvedValue([
      { url: 'https://a.com/product/1', title: 'A', content: '$2' },
      { url: 'https://b.com/product/2', title: 'B', content: '$4' },
    ]);
    vi.mocked(getAnthropic).mockReturnValue({
      messages: {
        create: vi
          .fn()
          .mockResolvedValueOnce({ content: [{ type: 'text', text: 'query' }] })
          .mockResolvedValueOnce({
            content: [
              {
                type: 'text',
                text: JSON.stringify([
                  candidateJson('WrongBrand', 2, 'https://a.com/product/1', {
                    brandMatch: false,
                    sizeMatch: false,
                  }),
                  candidateJson('Right', 4, 'https://b.com/product/2'),
                ]),
              },
            ],
          }),
      },
    } as never);

    const { researchOfferWithClaude } = await import('../research');
    const result = await researchOfferWithClaude(makeItem(), { orgId: 'org-test' });

    expect(result!.vendorName).toBe('Right');
    expect(result!.alternates).toBeUndefined();
  });

  it('returns null when all candidates fall below the confidence threshold', async () => {
    const { tavilySearch } = await import('../tavily');
    const { getAnthropic } = await import('@/lib/claude/client');

    vi.mocked(tavilySearch).mockResolvedValue([
      { url: 'https://a.com/product/1', title: 'A', content: '$2' },
    ]);
    vi.mocked(getAnthropic).mockReturnValue({
      messages: {
        create: vi
          .fn()
          .mockResolvedValueOnce({ content: [{ type: 'text', text: 'query' }] })
          // Persistent: the fallback-query attempt re-extracts and must fail the same way.
          .mockResolvedValue({
            content: [
              {
                type: 'text',
                text: JSON.stringify([
                  candidateJson('WrongEverything', 2, 'https://a.com/product/1', {
                    brandMatch: false,
                    sizeMatch: false,
                    variantMatch: false,
                  }),
                ]),
              },
            ],
          }),
      },
    } as never);

    const { researchOfferWithClaude } = await import('../research');
    expect(await researchOfferWithClaude(makeItem(), { orgId: 'org-test' })).toBeNull();
  });

  it('promotes a product-page sibling (already fetched) when the winner cited a category page', async () => {
    const { tavilySearch, tavilyFindProductPage } = await import('../tavily');
    const { getAnthropic } = await import('@/lib/claude/client');

    vi.mocked(tavilySearch).mockResolvedValue([
      { url: 'https://store.com/search?q=beans', title: 'Search', content: '$0.80/can' },
      { url: 'https://store.com/product/beans-1', title: 'Beans', content: 'Black Beans 15 oz' },
    ]);
    const mockCreate = vi
      .fn()
      .mockResolvedValueOnce({ content: [{ type: 'text', text: 'query' }] })
      // Step-3 extraction: one candidate, citing the category page.
      .mockResolvedValueOnce({
        content: [
          {
            type: 'text',
            text: JSON.stringify([candidateJson('Store', 0.8, 'https://store.com/search?q=beans')]),
          },
        ],
      })
      // Sibling re-extraction over the already-fetched product page.
      .mockResolvedValueOnce({
        content: [
          {
            type: 'text',
            text: JSON.stringify([
              candidateJson('Store', 0.8, 'https://store.com/product/beans-1'),
            ]),
          },
        ],
      });
    vi.mocked(getAnthropic).mockReturnValue({ messages: { create: mockCreate } } as never);

    const { researchOfferWithClaude } = await import('../research');
    const result = await researchOfferWithClaude(makeItem(), { orgId: 'org-test' });

    expect(result).not.toBeNull();
    expect(result!.sourceUrl).toBe('https://store.com/product/beans-1');
    // Sibling promotion is free — no fallback product-page search was spent.
    expect(tavilyFindProductPage).not.toHaveBeenCalled();
  });

  it('demotes an unverifiable winner and falls through to a survivor that verifies on its own page', async () => {
    const { tavilySearch, tavilyFindProductPage } = await import('../tavily');
    const { getAnthropic } = await import('@/lib/claude/client');

    vi.mocked(tavilyFindProductPage).mockResolvedValue(null);
    vi.mocked(tavilySearch).mockResolvedValue([
      { url: 'https://a.com/blog/deals', title: 'Deals', content: '$3' },
      { url: 'https://b.com/product/2', title: 'B', content: '$4' },
    ]);
    const mockCreate = vi
      .fn()
      .mockResolvedValueOnce({ content: [{ type: 'text', text: 'query' }] })
      .mockResolvedValueOnce({
        content: [
          {
            type: 'text',
            text: JSON.stringify([
              // Cheapest cites an invented URL Tavily never returned.
              candidateJson('Hallucinated', 3, 'https://a.com/dp/INVENTED'),
              candidateJson('Verified', 4, 'https://b.com/product/2'),
            ]),
          },
        ],
      })
      // Sibling re-extraction over b.com/product/2 finds nothing usable.
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '[]' }] });
    vi.mocked(getAnthropic).mockReturnValue({ messages: { create: mockCreate } } as never);

    const { researchOfferWithClaude } = await import('../research');
    const result = await researchOfferWithClaude(makeItem(), { orgId: 'org-test' });

    // The unverifiable winner is dropped (not surfaced, not an alternate);
    // the next survivor verifies directly on its own product page.
    expect(result).not.toBeNull();
    expect(result!.vendorName).toBe('Verified');
    expect(result!.alternates).toBeUndefined();
  }, 15_000);

  it('retries with the broadened fallback query when the first search extracts nothing', async () => {
    const { tavilySearch } = await import('../tavily');
    const { getAnthropic } = await import('@/lib/claude/client');

    vi.mocked(tavilySearch)
      // First search lands on a product page with no readable base price.
      .mockResolvedValueOnce([
        { url: 'https://a.com/product/no-price', title: 'NP', content: 'bulk pricing on request' },
      ])
      .mockResolvedValueOnce([{ url: 'https://b.com/product/2', title: 'B', content: '$4' }]);
    const mockCreate = vi
      .fn()
      .mockResolvedValueOnce({ content: [{ type: 'text', text: 'optimized query' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '[]' }] })
      .mockResolvedValueOnce({
        content: [
          {
            type: 'text',
            text: JSON.stringify([candidateJson('Fallback', 4, 'https://b.com/product/2')]),
          },
        ],
      });
    vi.mocked(getAnthropic).mockReturnValue({ messages: { create: mockCreate } } as never);

    const { researchOfferWithClaude } = await import('../research');
    const result = await researchOfferWithClaude(makeItem(), { orgId: 'org-test' });

    expect(result).not.toBeNull();
    expect(result!.vendorName).toBe('Fallback');
    expect(tavilySearch).toHaveBeenCalledTimes(2);
    // The fallback query is deterministic (no second query-gen model call).
    expect(vi.mocked(tavilySearch).mock.calls[1]![0]).toBe('Black Beans 15 oz price buy online');
  });

  it('retries when the first search returns no results at all', async () => {
    const { tavilySearch } = await import('../tavily');
    const { getAnthropic } = await import('@/lib/claude/client');

    vi.mocked(tavilySearch)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ url: 'https://b.com/product/2', title: 'B', content: '$4' }]);
    const mockCreate = vi
      .fn()
      .mockResolvedValueOnce({ content: [{ type: 'text', text: 'optimized query' }] })
      .mockResolvedValueOnce({
        content: [
          {
            type: 'text',
            text: JSON.stringify([candidateJson('Fallback', 4, 'https://b.com/product/2')]),
          },
        ],
      });
    vi.mocked(getAnthropic).mockReturnValue({ messages: { create: mockCreate } } as never);

    const { researchOfferWithClaude } = await import('../research');
    const result = await researchOfferWithClaude(makeItem(), { orgId: 'org-test' });

    expect(result).not.toBeNull();
    expect(result!.vendorName).toBe('Fallback');
    expect(tavilySearch).toHaveBeenCalledTimes(2);
  });

  // A rate-limited search checked nothing, so it fails rather than answering
  // "no price found" — the scan stamp and the item page must not call it a check.
  it('fails after a Tavily rate limit without retrying (never hammer a 429)', async () => {
    const { tavilySearch } = await import('../tavily');
    const { getAnthropic } = await import('@/lib/claude/client');

    vi.mocked(tavilySearch).mockRejectedValue(new Error('429 rate limit exceeded'));
    vi.mocked(getAnthropic).mockReturnValue({
      messages: {
        create: vi.fn().mockResolvedValueOnce({ content: [{ type: 'text', text: 'query' }] }),
      },
    } as never);

    const { researchOfferWithClaude } = await import('../research');
    const { ResearchRateLimitedError } = await import('../pipeline');
    await expect(researchOfferWithClaude(makeItem(), { orgId: 'org-test' })).rejects.toBeInstanceOf(
      ResearchRateLimitedError,
    );
    expect(tavilySearch).toHaveBeenCalledTimes(1);
  });

  it('does not run the deterministic fallback query after Tavily quota is exhausted', async () => {
    const { tavilySearch } = await import('../tavily');
    const { getAnthropic } = await import('@/lib/claude/client');

    vi.mocked(tavilySearch).mockRejectedValue(
      new Error('Your request exceeds your plan usage limit'),
    );
    vi.mocked(getAnthropic).mockReturnValue({
      messages: {
        create: vi.fn().mockResolvedValueOnce({ content: [{ type: 'text', text: 'query' }] }),
      },
    } as never);

    const { researchOfferWithClaude } = await import('../research');
    await expect(researchOfferWithClaude(makeItem(), { orgId: 'org-test' })).rejects.toMatchObject({
      name: 'UpstreamQuotaError',
      code: 'upstream_quota',
    });
    expect(tavilySearch).toHaveBeenCalledTimes(1);
  });

  it('returns null when the fallback attempt also finds nothing', async () => {
    const { tavilySearch } = await import('../tavily');
    const { getAnthropic } = await import('@/lib/claude/client');
    const { meterAiUsage } = await import('@/lib/ai-credit/record');

    vi.mocked(tavilySearch).mockResolvedValue([
      { url: 'https://a.com/product/no-price', title: 'NP', content: 'call for pricing' },
    ]);
    const mockCreate = vi
      .fn()
      .mockResolvedValueOnce({ content: [{ type: 'text', text: 'optimized query' }] })
      .mockResolvedValue({ content: [{ type: 'text', text: '[]' }] });
    vi.mocked(getAnthropic).mockReturnValue({ messages: { create: mockCreate } } as never);

    const { researchOfferWithClaude } = await import('../research');
    expect(await researchOfferWithClaude(makeItem(), { orgId: 'org-test' })).toBeNull();
    expect(tavilySearch).toHaveBeenCalledTimes(2);
    expect(mockCreate).toHaveBeenCalledTimes(3);
    expect(meterAiUsage).toHaveBeenCalledTimes(3);
    expect(meterAiUsage).toHaveBeenNthCalledWith(
      1,
      { orgId: 'org-test' },
      'claude-haiku-test',
      'research',
      undefined,
    );
  });
});
