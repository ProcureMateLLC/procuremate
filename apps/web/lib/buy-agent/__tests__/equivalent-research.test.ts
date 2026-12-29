import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ItemToResearch } from '../compute';
import type * as TavilyModule from '../tavily';

vi.mock('@/lib/buy/product-image-load', () => ({
  resolveProductImage: vi.fn().mockResolvedValue(null),
}));
// Metering writes to Supabase; keep this orchestration test independent of its IO.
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

describe('researchEquivalentWithClaude', () => {
  beforeEach(() => {
    process.env.ANTHROPIC_API_KEY = 'test-key';
    vi.resetModules();
    vi.clearAllMocks();
  });

  it('returns a ResearchedOffer with notes and sourceUrl when pipeline succeeds', async () => {
    const { tavilySearch } = await import('../tavily');
    const { getAnthropic } = await import('@/lib/claude/client');
    const { meterAiUsage } = await import('@/lib/ai-credit/record');

    vi.mocked(tavilySearch).mockResolvedValue([
      {
        url: 'https://amazon.com/dp/B00GENERIC',
        title: 'Store Brand Dish Soap 1 Gal',
        content: 'Unit price: $10.49. Same cleaning power. Free shipping.',
      },
    ]);

    vi.mocked(getAnthropic).mockReturnValue({
      messages: {
        create: vi
          .fn()
          .mockResolvedValueOnce({
            content: [
              { type: 'text', text: 'cheaper alternative to Dawn dish soap 1 gal food service' },
            ],
          })
          .mockResolvedValueOnce({
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  vendorName: 'Amazon Business',
                  vendorWebsite: 'https://amazon.com',
                  unitPrice: 10.49,
                  packSize: 1,
                  shipping: 0,
                  taxesFees: null,
                  sourceUrl: 'https://amazon.com/dp/B00GENERIC',
                  whatDiffers: 'Store brand instead of Dawn name-brand',
                  equivalentReason: 'Same surfactant formula, no active ingredient change',
                }),
              },
            ],
          }),
      },
    } as never);

    const { researchEquivalentWithClaude } = await import('../equivalent-research');
    const result = await researchEquivalentWithClaude(makeItem(), { orgId: 'org-test' });

    expect(result).not.toBeNull();
    expect(result!.vendorName).toBe('Amazon Business');
    expect(result!.unitPrice).toBe(10.49);
    expect(result!.sourceUrl).toBe('https://amazon.com/dp/B00GENERIC');
    expect(result!.notes).toContain('Store brand');
    expect(result!.notes).toContain('Same surfactant formula');
    expect(meterAiUsage).toHaveBeenCalledTimes(2);
    expect(meterAiUsage).toHaveBeenNthCalledWith(
      1,
      { orgId: 'org-test' },
      'claude-haiku-test',
      'research',
      undefined,
    );
    expect(meterAiUsage).toHaveBeenNthCalledWith(
      2,
      { orgId: 'org-test' },
      'claude-haiku-test',
      'research',
      undefined,
      { logExtra: undefined },
    );
  });

  it('drives the product-page fallback with the clean productName, not the whatDiffers notes', async () => {
    const { tavilySearch, tavilyFindProductPage } = await import('../tavily');
    const { getAnthropic } = await import('@/lib/claude/client');

    // First extraction returns a CATEGORY url, so Step 4 fallback fires.
    vi.mocked(tavilySearch).mockResolvedValue([
      {
        url: 'https://www.walmart.com/search?q=dish+soap',
        title: 'Dish Soap - Walmart.com',
        content: 'Joy Professional Dish Soap 1 gal — $8.47 per bottle.',
      },
    ]);
    vi.mocked(tavilyFindProductPage).mockResolvedValue({
      url: 'https://www.walmart.com/ip/joy-professional/123',
      title: 'Joy Professional Dish Soap 1 gal',
      content: 'Joy Professional Dish Soap 1 gal — $8.47 per bottle.',
    });

    const extractionJson = JSON.stringify({
      vendorName: 'Walmart',
      vendorWebsite: 'walmart.com',
      unitPrice: 8.47,
      packSize: 1,
      shipping: 0,
      taxesFees: null,
      sourceUrl: 'https://www.walmart.com/search?q=dish+soap',
      productName: 'Joy Professional Dish Soap 1 gal',
      whatDiffers: 'Joy Professional uses a lemon scent vs Dawn Professional original scent.',
      equivalentReason: 'Both are professional-grade pot and pan dish detergents.',
    });

    vi.mocked(getAnthropic).mockReturnValue({
      messages: {
        create: vi
          .fn()
          .mockResolvedValueOnce({ content: [{ type: 'text', text: 'query here' }] })
          .mockResolvedValueOnce({ content: [{ type: 'text', text: extractionJson }] })
          .mockResolvedValueOnce({ content: [{ type: 'text', text: extractionJson }] }),
      },
    } as never);

    const { researchEquivalentWithClaude } = await import('../equivalent-research');
    const result = await researchEquivalentWithClaude(makeItem(), { orgId: 'org-test' });

    // The fallback must be called with the clean product name — not the prose sentence.
    expect(tavilyFindProductPage).toHaveBeenCalledWith(
      'Joy Professional Dish Soap 1 gal',
      'Walmart',
    );
    expect(result).not.toBeNull();
    expect(result!.sourceUrl).toBe('https://www.walmart.com/ip/joy-professional/123');
  });

  it('returns null when Tavily finds no results', async () => {
    const { tavilySearch } = await import('../tavily');
    const { getAnthropic } = await import('@/lib/claude/client');

    vi.mocked(tavilySearch).mockResolvedValue([]);
    vi.mocked(getAnthropic).mockReturnValue({
      messages: {
        create: vi.fn().mockResolvedValueOnce({
          content: [{ type: 'text', text: 'cheaper alternative to Dawn dish soap' }],
        }),
      },
    } as never);

    const { researchEquivalentWithClaude } = await import('../equivalent-research');
    const result = await researchEquivalentWithClaude(makeItem(), { orgId: 'org-test' });
    expect(result).toBeNull();
  });

  it('returns null when Claude returns the skip sentinel', async () => {
    const { tavilySearch } = await import('../tavily');
    const { getAnthropic } = await import('@/lib/claude/client');

    vi.mocked(tavilySearch).mockResolvedValue([
      { url: 'https://example.com', title: 'Wrong product', content: 'Not equivalent' },
    ]);

    vi.mocked(getAnthropic).mockReturnValue({
      messages: {
        create: vi
          .fn()
          .mockResolvedValueOnce({ content: [{ type: 'text', text: 'query here' }] })
          .mockResolvedValue({ content: [{ type: 'text', text: '{"vendorName":""}' }] }),
      },
    } as never);

    const { researchEquivalentWithClaude } = await import('../equivalent-research');
    const result = await researchEquivalentWithClaude(makeItem(), { orgId: 'org-test' });
    expect(result).toBeNull();
  });

  it('returns null when Claude extraction returns malformed JSON', async () => {
    const { tavilySearch } = await import('../tavily');
    const { getAnthropic } = await import('@/lib/claude/client');

    vi.mocked(tavilySearch).mockResolvedValue([
      { url: 'https://example.com', title: 'Product', content: 'content' },
    ]);

    vi.mocked(getAnthropic).mockReturnValue({
      messages: {
        create: vi
          .fn()
          .mockResolvedValueOnce({ content: [{ type: 'text', text: 'query' }] })
          .mockResolvedValue({ content: [{ type: 'text', text: 'not json' }] }),
      },
    } as never);

    const { researchEquivalentWithClaude } = await import('../equivalent-research');
    const result = await researchEquivalentWithClaude(makeItem(), { orgId: 'org-test' });
    expect(result).toBeNull();
  });

  it('fails on Tavily 429 instead of answering "none found"', async () => {
    const { tavilySearch } = await import('../tavily');
    const { getAnthropic } = await import('@/lib/claude/client');

    vi.mocked(tavilySearch).mockRejectedValue(new Error('429 rate limit exceeded'));
    vi.mocked(getAnthropic).mockReturnValue({
      messages: {
        create: vi.fn().mockResolvedValueOnce({
          content: [{ type: 'text', text: 'query' }],
        }),
      },
    } as never);

    const { researchEquivalentWithClaude } = await import('../equivalent-research');
    const { ResearchRateLimitedError } = await import('../pipeline');
    await expect(
      researchEquivalentWithClaude(makeItem(), { orgId: 'org-test' }),
    ).rejects.toBeInstanceOf(ResearchRateLimitedError);
    expect(tavilySearch).toHaveBeenCalledTimes(1);
  });
});

describe('parseEquivalentOffer', () => {
  it('returns null when vendorName is empty (model skip sentinel)', async () => {
    const { parseEquivalentOffer } = await import('../equivalent-research');
    expect(parseEquivalentOffer('{"vendorName":""}')).toBeNull();
  });

  it('returns null when equivalentReason is missing', async () => {
    const { parseEquivalentOffer } = await import('../equivalent-research');
    const json = JSON.stringify({ vendorName: 'AcmeCo', unitPrice: 5, whatDiffers: 'brand' });
    expect(parseEquivalentOffer(json)).toBeNull();
  });

  it('parses a valid equivalent offer and combines notes', async () => {
    const { parseEquivalentOffer } = await import('../equivalent-research');
    const raw = JSON.stringify({
      vendorName: 'GenericCo',
      unitPrice: 4.5,
      packSize: 100,
      shipping: 3,
      whatDiffers: 'Generic brand instead of name-brand',
      equivalentReason: 'Same active ingredients, same concentration',
      sourceUrl: 'https://example.com',
    });
    const result = parseEquivalentOffer(raw);
    expect(result).not.toBeNull();
    expect(result!.vendorName).toBe('GenericCo');
    expect(result!.unitPrice).toBe(4.5);
    expect(result!.notes).toContain('Same active ingredients');
    expect(result!.notes).toContain('Generic brand');
  });
});

describe('parseManyEquivalentOffers', () => {
  it('parses an array with per-candidate equivalentReason and equivalence confidence', async () => {
    const { parseManyEquivalentOffers } = await import('../equivalent-research');
    const offers = parseManyEquivalentOffers(
      JSON.stringify([
        {
          vendorName: 'GenericCo',
          unitPrice: 4.5,
          whatDiffers: 'Generic brand',
          equivalentReason: 'Same active ingredients',
          functionMatch: true,
          comparableSize: true,
        },
        {
          vendorName: 'OffLabel',
          unitPrice: 2,
          whatDiffers: 'Different function',
          equivalentReason: 'Cheaper but different use',
          functionMatch: false,
          comparableSize: true,
        },
      ]),
    );
    expect(offers).toHaveLength(2);
    expect(offers[0]!.matchConfidence).toBe(1);
    expect(offers[0]!.notes).toContain('Same active ingredients');
    // Non-functional substitute scores 0 — the selection threshold will drop it.
    expect(offers[1]!.matchConfidence).toBe(0);
  });

  it('drops entries missing equivalentReason; legacy single object still parses', async () => {
    const { parseManyEquivalentOffers } = await import('../equivalent-research');
    expect(parseManyEquivalentOffers(JSON.stringify([{ vendorName: 'X', unitPrice: 1 }]))).toEqual(
      [],
    );
    const legacy = parseManyEquivalentOffers(
      JSON.stringify({
        vendorName: 'GenericCo',
        unitPrice: 4.5,
        equivalentReason: 'Same function',
      }),
    );
    expect(legacy).toHaveLength(1);
    expect(legacy[0]!.matchConfidence).toBeUndefined();
  });
});
