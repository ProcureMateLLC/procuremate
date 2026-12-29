import { describe, expect, it } from 'vitest';
import { selectedProductSchema, selectedProductIdentity } from '../selected-product';

const selection = {
  title: 'Acme USB-C cable, 2m, pack of 12',
  brand: 'Acme',
  productUrl: 'https://www.amazon.com/dp/B000ABCDEF?variant=blue',
  packSize: 12,
  unit: 'cable',
  packPrice: 24,
  shipping: null,
  targetItemId: null,
  confirmExisting: false,
};

describe('selected product identity', () => {
  it('keeps the variant URL, full title, brand and confirmed counting unit', () => {
    const input = selectedProductSchema.parse(selection);
    expect(selectedProductIdentity(input)).toEqual({
      version: 'selected-listing-v1',
      productUrl: selection.productUrl,
      title: selection.title,
      brand: 'Acme',
      packSize: 12,
      unit: 'cable',
    });
  });
  it.each([null, 0, 1.5, 10001])(
    'does not turn unknown or invalid pack %s into one',
    (packSize) => {
      expect(selectedProductSchema.safeParse({ ...selection, packSize }).success).toBe(false);
    },
  );
  it('requires an explicit confirmation of an existing stock identity', () => {
    expect(
      selectedProductSchema.safeParse({
        ...selection,
        targetItemId: '11111111-1111-4111-8111-111111111111',
      }).success,
    ).toBe(false);
  });
  it('never accepts stock, tenant, or provider-certification instructions', () => {
    for (const extra of [
      { quantity_on_hand: 24 },
      { organizationId: 'other' },
      { verified: true },
    ]) {
      expect(selectedProductSchema.safeParse({ ...selection, ...extra }).success).toBe(false);
    }
  });
  it('rejects unsupported and credential-bearing store links', () => {
    for (const productUrl of [
      'https://amazon.com.evil.test/x',
      'https://user:pass@amazon.com/dp/B000ABCDEF',
    ]) {
      expect(selectedProductSchema.safeParse({ ...selection, productUrl }).success).toBe(false);
    }
  });
});
