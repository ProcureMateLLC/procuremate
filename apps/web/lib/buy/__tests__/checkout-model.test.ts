import { describe, expect, it } from 'vitest';
import { buildCheckoutModel } from '../checkout-model';
import type { CartLine } from '../checkout-model';

const line = (over: Partial<CartLine> = {}): CartLine => ({
  key: 'k',
  name: 'Gloves',
  category: null,
  vendorId: 'v',
  vendorName: 'Amazon',
  packPrice: 10,
  packSize: 1,
  unitPrice: 10,
  qty: 2,
  itemId: 'item',
  productUrl: 'https://www.amazon.com/dp/B07JGBW826',
  recId: 'rec',
  ...over,
});

describe('buildCheckoutModel', () => {
  it('groups a connected retailer as orderable with a subtotal', () => {
    const model = buildCheckoutModel([line()], new Set(['amazon']));
    expect(model.orderable).toHaveLength(1);
    expect(model.orderable[0]?.retailer).toBe('amazon');
    expect(model.orderable[0]?.subtotal).toBe(20);
    expect(model.needsConnection).toHaveLength(0);
  });

  it('routes a supported-but-unconnected retailer to needsConnection', () => {
    const model = buildCheckoutModel([line()], new Set());
    expect(model.orderable).toHaveLength(0);
    expect(model.needsConnection).toHaveLength(1);
    expect(model.needsConnection[0]?.connected).toBe(false);
  });

  it('sends an unsupported-retailer line to external (never purchasable in-platform)', () => {
    const model = buildCheckoutModel(
      [line({ key: 'm', productUrl: 'https://www.medline.com/product/x' })],
      new Set(['amazon']),
    );
    expect(model.external).toHaveLength(1);
    expect(model.orderable).toHaveLength(0);
  });

  it('sends a line with no product URL to external', () => {
    const model = buildCheckoutModel([line({ productUrl: null })], new Set(['amazon']));
    expect(model.external).toHaveLength(1);
  });

  it('splits a mixed cart into one group per retailer', () => {
    const model = buildCheckoutModel(
      [
        line({ key: 'a', productUrl: 'https://www.amazon.com/dp/B07JGBW826' }),
        line({ key: 'w', productUrl: 'https://www.walmart.com/ip/x/12345' }),
      ],
      new Set(['amazon', 'walmart']),
    );
    expect(model.orderable).toHaveLength(2);
    expect(model.orderable.map((g) => g.retailer).sort()).toEqual(['amazon', 'walmart']);
  });
});

describe('buildCheckoutModel — sellers the rail refuses', () => {
  it('keeps a seller that must be verified first a “Buy at the store” line, even connected', () => {
    const model = buildCheckoutModel([line({ buyAtStore: true })], new Set(['amazon']));
    expect(model.orderable).toHaveLength(0);
    expect(model.needsConnection).toHaveLength(0);
    // Its page stays, so the line can still link to the store.
    expect(model.external).toEqual([line({ buyAtStore: true })]);
  });

  it('never lets such a line hold up the orderable lines on the same store', () => {
    const model = buildCheckoutModel(
      [line({ key: 'ok' }), line({ key: 'verify', buyAtStore: true })],
      new Set(['amazon']),
    );
    expect(model.orderable[0]?.lines.map((l) => l.key)).toEqual(['ok']);
    expect(model.external.map((l) => l.key)).toEqual(['verify']);
  });
});
