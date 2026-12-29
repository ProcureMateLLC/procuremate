import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../client', () => ({ zincRequest: vi.fn() }));
vi.mock('@/lib/ai-credit/record', () => ({ recordAiUsage: vi.fn(() => Promise.resolve()) }));
vi.mock('@/lib/ai-credit/pricing', () => ({ zincProductCallCostMicros: () => 10_000 }));

import { zincRequest } from '../client';
import { recordAiUsage } from '@/lib/ai-credit/record';
import { ProviderRejectedError } from '@/lib/ordering/provider';
import { getZincProductOffers, listingUrl, searchZincProducts, toListing } from '../catalog';

const meter = { orgId: 'org-1' };
const ctx = { apiKey: 'zn_test_key' };

beforeEach(() => {
  vi.clearAllMocks();
});

describe('searchZincProducts', () => {
  it('asks Zinc’s product search for the retailer, with the query encoded', async () => {
    vi.mocked(zincRequest).mockResolvedValue({ status: 'completed', results: [] });
    await searchZincProducts('nitrile gloves & wipes', 'walmart', ctx, meter);
    expect(zincRequest).toHaveBeenCalledWith(
      '/products/search?query=nitrile+gloves+%26+wipes&retailer=walmart',
      { method: 'GET', apiKey: 'zn_test_key' },
    );
  });

  it('meters one Zinc call against the org after a successful answer', async () => {
    vi.mocked(zincRequest).mockResolvedValue({ status: 'completed', results: [] });
    await searchZincProducts('gloves', 'amazon', ctx, meter);
    expect(recordAiUsage).toHaveBeenCalledTimes(1);
    expect(recordAiUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: 'org-1',
        provider: 'zinc',
        kind: 'research',
        model: 'zinc:products/search',
        costMicros: 10_000,
      }),
    );
  });

  it('does not bill the org for a call Zinc refused', async () => {
    vi.mocked(zincRequest).mockRejectedValue(new Error('boom'));
    await expect(searchZincProducts('gloves', 'amazon', ctx, meter)).rejects.toThrow('boom');
    expect(recordAiUsage).not.toHaveBeenCalled();
  });

  it('does not bill a search Zinc answered as failed', async () => {
    vi.mocked(zincRequest).mockResolvedValue({
      status: 'failed',
      code: 'internal_error',
      message: null,
    });
    await expect(searchZincProducts('gloves', 'amazon', ctx, meter)).rejects.toBeInstanceOf(
      ProviderRejectedError,
    );
    expect(recordAiUsage).not.toHaveBeenCalled();
  });

  it('maps a result to a listing and drops what cannot be bought', async () => {
    vi.mocked(zincRequest).mockResolvedValue({
      status: 'completed',
      results: [
        {
          product_id: 'B07JGBW826',
          title: ' MedPride Nitrile Gloves, 100 Count ',
          brand: 'MedPride',
          image: 'https://m.media-amazon.com/images/I/abc.jpg',
          price: 1299,
          ship_price: 0,
          url: 'https://www.amazon.com/dp/B07JGBW826',
        },
        { product_id: 'B000NOPRICE', title: 'No price', price: null },
        { product_id: 'B000GONE', title: 'Sold out', price: 500, available: false },
        { product_id: 'B000NOTITLE', title: '', price: 500 },
      ],
    });
    const got = await searchZincProducts('gloves', 'amazon', ctx, meter);
    expect(got).toEqual([
      {
        retailer: 'amazon',
        title: 'MedPride Nitrile Gloves, 100 Count',
        brand: 'MedPride',
        imageUrl: 'https://m.media-amazon.com/images/I/abc.jpg',
        priceCents: 1299,
        shipPriceCents: 0,
        url: 'https://www.amazon.com/dp/B07JGBW826',
      },
    ]);
  });
});

// Zinc's per-seller offer, trimmed to what the mapper reads (PM-538).
const offer = (over: Record<string, unknown> = {}) => ({
  price: 999,
  condition: 'New',
  available: true,
  handling_days: { min: 0, max: 1 },
  shipping_options: [{ price: 0, delivery_days: { min: 2, max: 5 } }],
  ...over,
});

describe('search response validation', () => {
  it.each([
    null,
    {},
    'not an object',
    { status: 'pending', results: [] },
    { status: 'completed', results: null },
    { status: 'completed', results: {} },
    { status: 'completed', results: [null] },
    { status: 'completed', results: [{ title: 'Missing product id', price: 1299 }] },
    { status: 'completed', results: [{ product_id: 'X', title: 12, price: 1299 }] },
    { status: 'completed', results: [{ product_id: 'X', price: 1299 }] },
    { status: 'completed', results: [{ product_id: 'X', title: 'Gloves', price: 1299.5 }] },
    { status: 'completed', results: [{ product_id: 'X', title: 'Gloves', price: '1299' }] },
  ])('rejects unusable response %j without billing a successful search', async (reply) => {
    vi.mocked(zincRequest).mockResolvedValue(reply);
    await expect(searchZincProducts('gloves', 'amazon', ctx, meter)).rejects.toMatchObject({
      code: 'invalid_response',
    });
    expect(recordAiUsage).not.toHaveBeenCalled();
  });

  it('accepts documented empty defaults and extra provider fields', async () => {
    vi.mocked(zincRequest).mockResolvedValue({ status: 'completed', next_page: null });
    await expect(searchZincProducts('gloves', 'amazon', ctx, meter)).resolves.toEqual([]);
    expect(recordAiUsage).toHaveBeenCalledTimes(1);
  });
});

describe('getZincProductOffers', () => {
  it('asks Zinc for the product’s per-seller offers at that retailer', async () => {
    vi.mocked(zincRequest).mockResolvedValue({ status: 'completed', offers: [] });
    await getZincProductOffers('B07JGBW826', 'amazon', ctx, meter);
    expect(zincRequest).toHaveBeenCalledWith('/products/B07JGBW826/offers?retailer=amazon', {
      method: 'GET',
      apiKey: 'zn_test_key',
    });
  });

  it('encodes the product id as one path segment', async () => {
    vi.mocked(zincRequest).mockResolvedValue({ status: 'completed', offers: [] });
    await getZincProductOffers('A/B?C', 'walmart', ctx, meter);
    expect(zincRequest).toHaveBeenCalledWith('/products/A%2FB%3FC/offers?retailer=walmart', {
      method: 'GET',
      apiKey: 'zn_test_key',
    });
  });

  it('meters exactly one offers read against the org after Zinc answered', async () => {
    vi.mocked(zincRequest).mockResolvedValue({ status: 'completed', offers: [offer()] });
    await getZincProductOffers('B07JGBW826', 'amazon', ctx, meter);
    expect(recordAiUsage).toHaveBeenCalledTimes(1);
    expect(recordAiUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: 'org-1',
        provider: 'zinc',
        kind: 'research',
        model: 'zinc:products/offers',
        costMicros: 10_000,
        logExtra: { retailer: 'amazon' },
      }),
    );
  });

  it('does not bill a read Zinc refused', async () => {
    vi.mocked(zincRequest).mockRejectedValue(new Error('boom'));
    await expect(getZincProductOffers('B07JGBW826', 'amazon', ctx, meter)).rejects.toThrow('boom');
    expect(recordAiUsage).not.toHaveBeenCalled();
  });

  it('turns a `failed` answer into a rejection with Zinc’s code, unbilled', async () => {
    vi.mocked(zincRequest).mockResolvedValue({
      status: 'failed',
      code: 'product_not_found',
      message: 'No such product',
    });
    const err = await getZincProductOffers('B07JGBW826', 'amazon', ctx, meter).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ProviderRejectedError);
    expect((err as ProviderRejectedError).code).toBe('product_not_found');
    expect((err as ProviderRejectedError).message).toBe('No such product');
    expect(recordAiUsage).not.toHaveBeenCalled();
  });

  it('names a `failed` answer that carries no code or message', async () => {
    vi.mocked(zincRequest).mockResolvedValue({ status: 'failed', code: null, message: null });
    const err = await getZincProductOffers('B07JGBW826', 'amazon', ctx, meter).catch(
      (e: unknown) => e,
    );
    expect((err as ProviderRejectedError).code).toBe('failed');
    expect((err as ProviderRejectedError).message).toBeTruthy();
  });

  it('prices the cheapest delivered new offer, with its cheapest delivery and arrival', async () => {
    vi.mocked(zincRequest).mockResolvedValue({
      status: 'completed',
      offers: [
        offer({
          price: 999,
          handling_days: { min: 0, max: 1 },
          shipping_options: [
            { price: 599, delivery_days: { min: 1, max: 1 } },
            { price: 0, delivery_days: { min: 2, max: 5 } },
          ],
        }),
        // Cheaper, but used or not available: never the answer.
        offer({ price: 500, condition: 'Used - Good' }),
        offer({ price: 400, available: false }),
        offer({ price: 450, available: null }),
        // No usable price.
        offer({ price: null }),
        offer({ price: 0 }),
        // Lower sticker price, higher delivered total.
        offer({ price: 900, shipping_options: [{ price: 300, delivery_days: { max: 2 } }] }),
      ],
    });
    await expect(getZincProductOffers('B07JGBW826', 'amazon', ctx, meter)).resolves.toEqual({
      available: true,
      priceCents: 999,
      deliveryCents: 0,
      arrivalDays: 5,
    });
  });

  it('reads arrival from the delivery days alone, never adding the handling days', async () => {
    // Sandbox evidence: handling 5 and delivery 5 carried Zinc's own "FREE
    // delivery" date 5 days out, so the delivery days already count handling.
    vi.mocked(zincRequest).mockResolvedValue({
      status: 'completed',
      offers: [
        offer({
          handling_days: { min: 5, max: 5 },
          shipping_options: [{ price: 0, delivery_days: { min: 5, max: 5 } }],
        }),
      ],
    });
    expect(await getZincProductOffers('X1', 'amazon', ctx, meter)).toMatchObject({
      arrivalDays: 5,
    });

    vi.mocked(zincRequest).mockResolvedValue({
      status: 'completed',
      offers: [offer({ handling_days: null })],
    });
    expect(await getZincProductOffers('X1', 'walmart', ctx, meter)).toMatchObject({
      deliveryCents: 0,
      arrivalDays: 5,
    });
  });

  it('reads the condition without regard to case or padding', async () => {
    vi.mocked(zincRequest).mockResolvedValue({
      status: 'completed',
      offers: [offer({ condition: ' new ', price: 1299.4 })],
    });
    const got = await getZincProductOffers('B07JGBW826', 'amazon', ctx, meter);
    expect(got).toMatchObject({ available: true, priceCents: 1299 });
  });

  it('gives no arrival when Zinc left out the delivery days', async () => {
    vi.mocked(zincRequest).mockResolvedValue({
      status: 'completed',
      offers: [offer({ shipping_options: [{ price: 250 }] })],
    });
    expect(await getZincProductOffers('X1', 'walmart', ctx, meter)).toMatchObject({
      deliveryCents: 250,
      arrivalDays: null,
    });
  });

  it('knows neither delivery nor arrival when the offer lists no shipping', async () => {
    vi.mocked(zincRequest).mockResolvedValue({
      status: 'completed',
      offers: [offer({ price: 1497, shipping_options: [], handling_days: { min: 0, max: 0 } })],
    });
    await expect(getZincProductOffers('17989405975', 'walmart', ctx, meter)).resolves.toEqual({
      available: true,
      priceCents: 1497,
      deliveryCents: null,
      arrivalDays: null,
    });
  });

  it('ignores a shipping option with a negative or missing price', async () => {
    vi.mocked(zincRequest).mockResolvedValue({
      status: 'completed',
      offers: [
        offer({
          shipping_options: [
            { price: -100, delivery_days: { max: 1 } },
            { price: null, delivery_days: { max: 1 } },
            { price: 350, delivery_days: { max: 3 } },
          ],
        }),
      ],
    });
    expect(await getZincProductOffers('X1', 'amazon', ctx, meter)).toMatchObject({
      deliveryCents: 350,
      arrivalDays: 3,
    });
  });

  it('says not available when Zinc lists offers but none can be bought new', async () => {
    vi.mocked(zincRequest).mockResolvedValue({
      status: 'completed',
      offers: [offer({ available: false }), offer({ condition: 'Refurbished' })],
    });
    await expect(getZincProductOffers('X1', 'amazon', ctx, meter)).resolves.toEqual({
      available: false,
    });
  });

  it('says nothing when Zinc answered without an offer list', async () => {
    vi.mocked(zincRequest).mockResolvedValue({ status: 'completed' });
    await expect(getZincProductOffers('X1', 'amazon', ctx, meter)).resolves.toBeNull();
  });
});

describe('listingUrl', () => {
  it('prefers the URL Zinc returns', () => {
    expect(
      listingUrl('walmart', { product_id: '123', url: 'https://www.walmart.com/ip/x/123' }),
    ).toBe('https://www.walmart.com/ip/x/123');
  });

  it.each([
    ['amazon', 'B07JGBW826', 'https://www.amazon.com/dp/B07JGBW826'],
    ['walmart', '12345678', 'https://www.walmart.com/ip/12345678'],
  ] as const)('builds the canonical %s page from the product id', (retailer, id, expected) => {
    expect(listingUrl(retailer, { product_id: id })).toBe(expected);
  });

  it('never invents a page for a store whose ids the rail cannot turn into a URL', () => {
    expect(listingUrl('homedepot', { product_id: '100' })).toBeNull();
    expect(
      toListing('homedepot', { product_id: '100', title: 'Bucket', price: 500 })?.url,
    ).toBeNull();
  });
});
