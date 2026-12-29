import { describe, expect, it } from 'vitest';
import { computeMaxPriceCents, toCents } from '@procuremate/shared-types';
import { buildOrderRequest, orderIdempotencyKey, retryOrderIdempotencyKey } from '../order-request';
import type { BuildOrderLineInput } from '../order-request';
import type { ShipTo } from '../provider';

const shipTo: ShipTo = {
  name: 'Nursing AB Receiving',
  line1: '120 Ocean Pkwy',
  line2: null,
  city: 'Brooklyn',
  state: 'NY',
  postalCode: '11218',
  phone: '7185551234',
};

const line = (over: Partial<BuildOrderLineInput> = {}): BuildOrderLineInput => ({
  recommendationId: 'rec-1',
  inventoryItemId: 'item-1',
  productUrl: 'https://www.amazon.com/dp/B07JGBW826',
  quantity: 2,
  unitPriceDollars: 17.6,
  ...over,
});

describe('toCents', () => {
  it('rounds to integer cents without float drift', () => {
    expect(toCents(17.6)).toBe(1760);
    expect(toCents(0.1 + 0.2)).toBe(30);
    expect(toCents(34.995)).toBe(3500);
    expect(toCents(0)).toBe(0);
  });
});

describe('computeMaxPriceCents', () => {
  const lines = [
    { unitPriceCents: 1760, quantity: 2 },
    { unitPriceCents: 3499, quantity: 1 },
  ];

  it('caps at the line total plus the default tolerance', () => {
    // (1760*2 + 3499) = 7019; +5% = 7369.95 -> ceil 7370
    expect(computeMaxPriceCents(lines)).toBe(7370);
  });

  it('honours an explicit tolerance', () => {
    expect(computeMaxPriceCents(lines, 0)).toBe(7019);
  });

  it('never returns zero for a non-empty order', () => {
    expect(computeMaxPriceCents([{ unitPriceCents: 1, quantity: 1 }])).toBeGreaterThan(0);
  });
});

describe('buildOrderRequest', () => {
  it('keeps the purchased pack count separate from units per pack', () => {
    const result = buildOrderRequest({
      shipTo,
      lines: [line({ quantity: 2, packSize: 12, vendorId: 'vendor-1' })],
      idempotencyKey: 'packs',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.request.lines[0]).toMatchObject({
      quantity: 2,
      packSize: 12,
      unitPriceCents: 1760,
      vendorId: 'vendor-1',
    });
  });

  it('rejects fractional pack sizes before ordering', () => {
    expect(
      buildOrderRequest({
        shipTo,
        lines: [line({ packSize: 1.5 })],
        idempotencyKey: 'invalid-pack',
      }),
    ).toEqual({ ok: false, reason: 'invalid_quantity' });
  });

  it('builds a valid single-retailer request', () => {
    const res = buildOrderRequest({ shipTo, lines: [line()], idempotencyKey: 'idem-1' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.request.retailer).toBe('amazon');
    expect(res.request.lines[0]?.retailerProductId).toBe('B07JGBW826');
    expect(res.request.lines[0]?.unitPriceCents).toBe(1760);
    expect(res.request.maxPriceCents).toBe(Math.ceil(1760 * 2 * 1.05));
    expect(res.request.idempotencyKey).toBe('idem-1');
  });

  it('rejects an empty order', () => {
    const res = buildOrderRequest({ shipTo, lines: [], idempotencyKey: 'i' });
    expect(res).toEqual({ ok: false, reason: 'no_lines' });
  });

  // One provider order goes to one retailer. Mixing must split upstream.
  it('rejects lines spanning two retailers', () => {
    const res = buildOrderRequest({
      shipTo,
      lines: [line(), line({ productUrl: 'https://www.walmart.com/ip/x/12345' })],
      idempotencyKey: 'i',
    });
    expect(res).toEqual({ ok: false, reason: 'mixed_retailers' });
  });

  it('rejects an unsupported retailer', () => {
    const res = buildOrderRequest({
      shipTo,
      lines: [line({ productUrl: 'https://www.medline.com/product/x' })],
      idempotencyKey: 'i',
    });
    expect(res).toEqual({ ok: false, reason: 'unsupported_retailer' });
  });

  // Distinct from the medline case above, which is a store we never supported.
  // These three WERE offered, and were retired because Zinc will not order from
  // them on the customer's own account. Pinned here because it states the
  // product fact — a retired store is unorderable — rather than the mechanism.
  it.each(['costco', 'bestbuy', 'lowes'])('rejects a retired retailer (%s)', (r) => {
    const res = buildOrderRequest({
      shipTo,
      lines: [line({ productUrl: `https://www.${r}.com/p/thing/12345` })],
      idempotencyKey: 'i',
    });
    expect(res).toEqual({ ok: false, reason: 'unsupported_retailer' });
  });

  it.each([
    ['line1', { line1: '' }],
    ['city', { city: '' }],
    ['state', { state: '' }],
    ['postalCode', { postalCode: '' }],
    ['phone', { phone: '' }],
    ['name', { name: '' }],
  ])('rejects a ship-to missing %s', (_label, patch) => {
    const res = buildOrderRequest({
      shipTo: { ...shipTo, ...patch },
      lines: [line()],
      idempotencyKey: 'i',
    });
    expect(res).toEqual({ ok: false, reason: 'incomplete_ship_to' });
  });

  it('allows a null line2', () => {
    const res = buildOrderRequest({
      shipTo: { ...shipTo, line2: null },
      lines: [line()],
      idempotencyKey: 'i',
    });
    expect(res.ok).toBe(true);
  });

  it.each([0, -1, 1.5])('rejects quantity %s', (quantity) => {
    const res = buildOrderRequest({ shipTo, lines: [line({ quantity })], idempotencyKey: 'i' });
    expect(res).toEqual({ ok: false, reason: 'invalid_quantity' });
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects unit price %s',
    (unitPriceDollars) => {
      const res = buildOrderRequest({
        shipTo,
        lines: [line({ unitPriceDollars })],
        idempotencyKey: 'i',
      });
      expect(res).toEqual({ ok: false, reason: 'invalid_price' });
    },
  );
});

describe('orderIdempotencyKey', () => {
  const base = {
    organizationId: 'o-1',
    locationId: 'loc-1',
    lines: [{ inventoryItemId: 'a', quantity: 2, productUrl: 'https://x/dp/1' }],
    approvedTotalCents: 3520,
    dayBucket: '2026-07-24',
  };

  it('is stable for the same cart (so a retry re-sends the same key)', () => {
    expect(orderIdempotencyKey(base)).toBe(orderIdempotencyKey(base));
  });

  it('is order-independent across lines', () => {
    const a = {
      ...base,
      lines: [
        { inventoryItemId: 'a', quantity: 1, productUrl: 'u1' },
        { inventoryItemId: 'b', quantity: 1, productUrl: 'u2' },
      ],
    };
    const b = { ...base, lines: [...a.lines].reverse() };
    expect(orderIdempotencyKey(a)).toBe(orderIdempotencyKey(b));
  });

  it('differs by quantity, total, day and org (so distinct intents get distinct keys)', () => {
    const k = orderIdempotencyKey(base);
    expect(orderIdempotencyKey({ ...base, approvedTotalCents: 3521 })).not.toBe(k);
    expect(orderIdempotencyKey({ ...base, dayBucket: '2026-07-25' })).not.toBe(k);
    expect(orderIdempotencyKey({ ...base, organizationId: 'o-2' })).not.toBe(k);
    expect(orderIdempotencyKey({ ...base, lines: [{ ...base.lines[0]!, quantity: 3 }] })).not.toBe(
      k,
    );
  });

  it('stays within Zinc’s 36-char key ceiling', () => {
    expect(orderIdempotencyKey(base).length).toBeLessThanOrEqual(36);
  });
});

describe('retryOrderIdempotencyKey', () => {
  it('reuses the same key for concurrent retries of the same definitive failure', () => {
    const key = retryOrderIdempotencyKey('original-key', 'failed-order-1');
    expect(key).toBe(retryOrderIdempotencyKey('original-key', 'failed-order-1'));
    expect(key).not.toBe('original-key');
    expect(key.length).toBe(36);
  });

  it('gives each subsequent definitive failure its own deterministic attempt', () => {
    const first = retryOrderIdempotencyKey('original-key', 'failed-order-1');
    expect(retryOrderIdempotencyKey(first, 'failed-order-2')).not.toBe(first);
    expect(retryOrderIdempotencyKey('another-key', 'failed-order-1')).not.toBe(first);
  });
});
