import { describe, it, expect } from 'vitest';
import { verifiedOffersToPersist } from '../find-prices-offers';
import type { ResearchedOffer } from '../compute';

function offer(over: Partial<ResearchedOffer> = {}): ResearchedOffer {
  return {
    vendorName: 'Uline',
    unitPrice: 2,
    packSize: 1,
    shipping: 0,
    sourceUrl: 'https://uline.com/product/123',
    notes: null,
    ...over,
  };
}

describe('verifiedOffersToPersist', () => {
  it('returns [] for a null research result', () => {
    expect(verifiedOffersToPersist(null)).toEqual([]);
  });

  it('flattens the chosen offer plus its alternates', () => {
    const top = offer({
      alternates: [
        offer({ vendorName: 'Webstaurant', sourceUrl: 'https://webstaurantstore.com/p/9' }),
      ],
    });
    const out = verifiedOffersToPersist(top);
    expect(out.map((o) => o.vendor)).toEqual(['Uline', 'Webstaurant']);
  });

  it('drops offers without a verified http(s) product-page URL (no training-data estimates)', () => {
    const top = offer({
      sourceUrl: 'https://real.com/p',
      alternates: [
        offer({ vendorName: 'NoUrl', sourceUrl: null }),
        offer({ vendorName: 'BadScheme', sourceUrl: 'javascript:alert(1)' }),
        offer({ vendorName: 'Estimate', sourceUrl: 'estimate from training data' }),
      ],
    });
    expect(verifiedOffersToPersist(top).map((o) => o.vendor)).toEqual(['Uline']);
  });

  it('drops offers with no vendor name or a non-positive unit price', () => {
    const top = offer({
      alternates: [
        offer({ vendorName: '   ', sourceUrl: 'https://a.com/p' }),
        offer({ vendorName: 'Zero', unitPrice: 0, sourceUrl: 'https://b.com/p' }),
      ],
    });
    expect(verifiedOffersToPersist(top).map((o) => o.vendor)).toEqual(['Uline']);
  });

  it('dedups by vendor + url', () => {
    const top = offer({
      vendorName: 'Uline',
      sourceUrl: 'https://uline.com/p/1',
      alternates: [offer({ vendorName: 'uline', sourceUrl: 'https://uline.com/p/1' })],
    });
    expect(verifiedOffersToPersist(top)).toHaveLength(1);
  });

  it('maps fields, defaulting pack to 1 and shipping to 0, and carries the source URL', () => {
    const top = offer({
      vendorName: 'CaseVendor',
      unitPrice: 0.726,
      packSize: null,
      shipping: null,
      sourceUrl: 'https://casevendor.com/p',
      notes: 'Black Beans 15 oz — $0.73 per can',
    });
    const [o] = verifiedOffersToPersist(top);
    expect(o).toEqual({
      vendor: 'CaseVendor',
      url: 'https://casevendor.com/p',
      unit_price: 0.73,
      pack_size: 1,
      shipping: 0,
      currency: 'USD',
      source: 'https://casevendor.com/p',
      notes: 'Black Beans 15 oz — $0.73 per can',
    });
  });

  it('orders cheapest landed-per-unit first', () => {
    const top = offer({
      vendorName: 'Pricey',
      unitPrice: 5,
      shipping: 0,
      sourceUrl: 'https://pricey.com/p',
      alternates: [
        offer({
          vendorName: 'Cheap',
          unitPrice: 1,
          packSize: 10,
          shipping: 5,
          sourceUrl: 'https://cheap.com/p',
        }),
      ],
    });
    // Cheap landed = 1 + 5/10 = 1.5 < Pricey 5
    expect(verifiedOffersToPersist(top).map((o) => o.vendor)).toEqual(['Cheap', 'Pricey']);
  });
});
