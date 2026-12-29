import { describe, it, expect } from 'vitest';
import { compareDeliveredOffers } from '../delivered-comparison';
import { offerFixture, priceRequest } from './price-evidence-fixture';

describe('C15 delivered comparison consumer', () => {
  it('ranks actual required-quantity delivered totals rather than sticker or per-unit price', () => {
    const cheapSticker = offerFixture('cheap-sticker');
    cheapSticker.costs.price.amountMinor = '800';
    cheapSticker.costs.shipping.amountMinor = '1500';
    const result = compareDeliveredOffers(priceRequest, [cheapSticker, offerFixture('delivered')]);
    expect(result.bestOfferId).toBe('delivered');
    expect(result.rows[0]).toMatchObject({
      packs: '2',
      suppliedUnits: '24',
      excessUnits: '11',
      total: { amountMinor: '2500', currency: 'USD', exponent: 2 },
    });
    expect(result.rows[1]?.total?.amountMinor).toBe('3200');
  });
  it('compares different verified packs by total for the required quantity and preserves exact large money', () => {
    const single = offerFixture('single');
    single.conversion!.numerator = '1';
    single.quotedPacks = '13';
    single.costs.price.amountMinor = '100';
    single.costs.shipping.amountMinor = '0';
    expect(compareDeliveredOffers(priceRequest, [offerFixture(), single]).bestOfferId).toBe(
      'single',
    );
    single.costs.price.amountMinor = '9007199254740993';
    expect(compareDeliveredOffers(priceRequest, [single]).rows[0]?.total?.amountMinor).toBe(
      '117093590311633009',
    );
  });
  it('does not let unknown fees/tax, unverified packs, wrong variants/currency, subscriptions or late arrival win', () => {
    const cases = [
      { conversion: null },
      { variant: 'incompatible-1m' },
      { currency: 'EUR' },
      { requiresSubscription: true },
      { destinationId: 'another-building' },
      { expiresAt: '2026-10-25T00:00:00Z' },
      { arrival: { earliest: '2026-11-03T00:00:00Z', latest: '2026-11-05T00:00:00Z' } },
      { arrival: null },
      { quotedPacks: '1' },
    ];
    for (const patch of cases) {
      const result = compareDeliveredOffers(priceRequest, [{ ...offerFixture(), ...patch }]);
      expect(result.bestOfferId).toBeNull();
      expect(result.rows[0]?.reasons.length).toBeGreaterThan(0);
    }
    for (const state of ['unknown', 'estimated'] as const) {
      const offer = offerFixture();
      offer.costs.tax = { ...offer.costs.tax, state, amountMinor: null };
      expect(compareDeliveredOffers(priceRequest, [offer]).rows[0]).toMatchObject({
        eligible: false,
        total: null,
      });
    }
  });
  it('binds quantity-specific fees and eligible discounts, refusing negative exposure and invalid inputs', () => {
    const offer = offerFixture();
    offer.costs.discount.amountMinor = '500';
    expect(compareDeliveredOffers(priceRequest, [offer]).rows[0]?.total?.amountMinor).toBe('2000');
    offer.eligibility.discount = 'ineligible';
    expect(compareDeliveredOffers(priceRequest, [offer]).rows[0]?.total?.amountMinor).toBe('2500');
    offer.eligibility.discount = 'unknown';
    expect(compareDeliveredOffers(priceRequest, [offer]).bestOfferId).toBeNull();
    expect(compareDeliveredOffers({ ...priceRequest, requiredUnits: '0' }, [offer]).state).toBe(
      'unavailable',
    );
    expect(
      compareDeliveredOffers(priceRequest, [{ ...offer, organizationId: 'other' }]).bestOfferId,
    ).toBeNull();
  });
  it('requires the actual scoped P11 projection, never treating unknown timing as safe arrival', () => {
    expect(
      compareDeliveredOffers({ ...priceRequest, plan: null }, [offerFixture()]).rows[0]?.reasons,
    ).toContain('timing_unverified');
    const plan = structuredClone(priceRequest.plan!);
    plan.buildingId = 'another-building';
    expect(
      compareDeliveredOffers({ ...priceRequest, plan }, [offerFixture()]).bestOfferId,
    ).toBeNull();
  });
  it('does not return foreign quote identifiers or money and rejects conflicting quote copies', () => {
    const other = { ...offerFixture(), organizationId: 'other-organization' };
    expect(compareDeliveredOffers(priceRequest, [other]).rows[0]).toMatchObject({
      offerId: null,
      total: null,
      evidenceIds: [],
      reasons: ['wrong_organization'],
    });
    const a = offerFixture();
    const changed = structuredClone(a);
    changed.costs.price.amountMinor = '1';
    const result = compareDeliveredOffers(priceRequest, [a, changed]);
    expect(result.bestOfferId).toBeNull();
    expect(result.rows.every((row) => row.reasons.includes('duplicate_offer'))).toBe(true);
  });
  it('requires explicit subscription price permission even if the quote says the customer is eligible', () => {
    const offer = offerFixture();
    offer.requiresSubscription = true;
    offer.eligibility.subscription = 'eligible';
    expect(compareDeliveredOffers(priceRequest, [offer]).bestOfferId).toBeNull();
    expect(
      compareDeliveredOffers({ ...priceRequest, allowSubscriptionPrice: true }, [offer])
        .bestOfferId,
    ).toBe(offer.offerId);
  });
});
