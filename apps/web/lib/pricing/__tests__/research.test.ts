import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({ create: vi.fn(), meter: vi.fn() }));
vi.mock('@/lib/claude/client', () => ({
  getAnthropic: () => ({ messages: { create: mocks.create } }),
  PRIMARY_MODEL: 'claude-sonnet-4-6',
}));
vi.mock('@/lib/ai-credit/record', () => ({ meterAiUsage: mocks.meter }));

import { costMicros } from '@/lib/ai-credit/pricing';
import { parseOffer, researchPrice } from '../research';

describe('parseOffer', () => {
  it('parses a complete valid offer', () => {
    const text = JSON.stringify({
      unitPrice: 5.99,
      packSize: 10,
      shipping: 3.5,
      taxesFees: null,
      sourceUrl: 'https://example.com/product',
      notes: 'box of 10',
    });
    expect(parseOffer(text)).toEqual({
      unitPrice: 5.99,
      packSize: 10,
      shipping: 3.5,
      taxesFees: null,
      sourceUrl: 'https://example.com/product',
      notes: 'box of 10',
    });
  });

  it('returns null when unitPrice is missing', () => {
    expect(parseOffer('{"packSize": 10}')).toBeNull();
  });

  it('returns null when unitPrice is zero (model sentinel for "not found")', () => {
    expect(parseOffer('{"unitPrice": 0}')).toBeNull();
  });

  it('returns null when unitPrice is negative', () => {
    expect(parseOffer('{"unitPrice": -5}')).toBeNull();
  });

  it('returns null on unparseable text', () => {
    expect(parseOffer('vendor does not carry this item')).toBeNull();
  });

  it('extracts JSON from prose-wrapped response', () => {
    const text =
      'Here is what I found: {"unitPrice": 12.5, "packSize": null, "shipping": null, "taxesFees": null, "sourceUrl": null, "notes": null}';
    const result = parseOffer(text);
    expect(result?.unitPrice).toBe(12.5);
    expect(result?.shipping).toBeNull();
  });

  it('returns null shipping and taxesFees when not positive numbers', () => {
    const result = parseOffer('{"unitPrice": 5, "shipping": 0, "taxesFees": -1}');
    expect(result?.shipping).toBeNull();
    expect(result?.taxesFees).toBeNull();
  });
});

describe('researchPrice', () => {
  const item = { displayName: 'Nitrile gloves', category: 'PPE', identifiers: [] };
  const vendor = { name: 'Uline', website: 'https://uline.com' };
  const meter = { orgId: 'org-1' };
  const usage = { input_tokens: 10_000, output_tokens: 200 };

  function reply(text: string) {
    return { model: 'claude-sonnet-4-6', usage, content: [{ type: 'text', text }] };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.meter.mockResolvedValue(undefined);
  });

  it('returns the offer with exactly what the meter charged for the call', async () => {
    mocks.create.mockResolvedValue(
      reply('{"unitPrice": 12.5, "packSize": 100, "sourceUrl": "https://uline.com/p/1"}'),
    );
    const result = await researchPrice(item, vendor, meter);
    expect(result.offer).toMatchObject({ unitPrice: 12.5, packSize: 100 });
    // The same function the meter bills with, so the stored cost is the charge.
    expect(result.costMicros).toBe(costMicros('claude-sonnet-4-6', usage));
    expect(result.costMicros).toBe(33_000);
    expect(mocks.meter).toHaveBeenCalledWith(meter, 'claude-sonnet-4-6', 'research', usage);
  });

  it('still reports the cost when the store showed no price', async () => {
    mocks.create.mockResolvedValue(reply('{"unitPrice": 0}'));
    expect(await researchPrice(item, vendor, meter)).toEqual({ offer: null, costMicros: 33_000 });
  });

  it('bounds the call so one slow check cannot eat the whole sweep', async () => {
    mocks.create.mockResolvedValue(reply('{"unitPrice": 0}'));
    await researchPrice(item, vendor, meter);
    expect(mocks.create).toHaveBeenCalledWith(expect.anything(), {
      timeout: 45_000,
      maxRetries: 1,
    });
  });

  it("hands the caller's stop signal to the call, so the sweep can cut a check off", async () => {
    mocks.create.mockResolvedValue(reply('{"unitPrice": 0}'));
    const stop = new AbortController();
    await researchPrice(item, vendor, meter, stop.signal);
    expect(mocks.create).toHaveBeenCalledWith(expect.anything(), {
      timeout: 45_000,
      maxRetries: 1,
      signal: stop.signal,
    });
  });

  it('makes no call, and costs nothing, for a store with no name', async () => {
    expect(await researchPrice(item, { name: '  ', website: null }, meter)).toEqual({
      offer: null,
      costMicros: null,
    });
    expect(mocks.create).not.toHaveBeenCalled();
  });
});
