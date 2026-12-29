import { describe, it, expect } from 'vitest';
import { isValidStripePriceId, normalizeStripePriceId } from '../price-id';

describe('normalizeStripePriceId', () => {
  it('leaves a clean id untouched', () => {
    expect(normalizeStripePriceId('STRIPE_PRICE_BASE', 'price_1ExampleExampleExample0')).toBe(
      'price_1ExampleExampleExample0',
    );
  });

  it('strips an echoed KEY= prefix — the exact PM-426 value', () => {
    expect(
      normalizeStripePriceId(
        'STRIPE_PRICE_LOCATION_ADDON',
        'STRIPE_PRICE_LOCATION_ADDON=price_1ExampleExampleExample00',
      ),
    ).toBe('price_1ExampleExampleExample00');
  });

  it('strips surrounding whitespace and quotes', () => {
    expect(normalizeStripePriceId('STRIPE_PRICE_BASE', '  "price_abc123"  ')).toBe('price_abc123');
  });

  it('strips an echoed key that also carries spaces around the equals', () => {
    expect(normalizeStripePriceId('STRIPE_PRICE_BASE', 'STRIPE_PRICE_BASE = price_abc123')).toBe(
      'price_abc123',
    );
  });

  it('only strips the key it was given, not a different one', () => {
    // A value echoing the *other* key is a genuine mix-up, not a paste artifact —
    // leave it mangled so validation rejects it rather than silently using it.
    expect(
      normalizeStripePriceId('STRIPE_PRICE_BASE', 'STRIPE_PRICE_LOCATION_ADDON=price_abc123'),
    ).toBe('STRIPE_PRICE_LOCATION_ADDON=price_abc123');
  });

  it('does not treat regex metacharacters in the key name as a pattern', () => {
    expect(normalizeStripePriceId('A.B', 'AxB=price_abc123')).toBe('AxB=price_abc123');
  });
});

describe('isValidStripePriceId', () => {
  it('accepts a real Price id', () => {
    expect(isValidStripePriceId('price_1ExampleExampleExample00')).toBe(true);
  });

  it.each([
    ['the raw PM-426 value', 'STRIPE_PRICE_LOCATION_ADDON=price_1ExampleExampleExample00'],
    ['a Product id', 'prod_ABC123'],
    ['a lookup key', 'base_platform_fee'],
    ['an empty string', ''],
    ['a bare prefix', 'price_'],
    ['an id with a stray space', 'price_abc 123'],
  ])('rejects %s', (_label, value) => {
    expect(isValidStripePriceId(value)).toBe(false);
  });
});
