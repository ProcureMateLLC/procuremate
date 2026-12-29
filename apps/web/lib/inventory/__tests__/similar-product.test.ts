import { describe, it, expect } from 'vitest';
import { looksLikeSameProduct, findSimilarCanonical } from '../similar-product';
import type { CanonicalItem } from '../match-canonical';

describe('looksLikeSameProduct', () => {
  it('treats an exact re-type / casing / spacing variant as the same product', () => {
    expect(looksLikeSameProduct('Mountain Dew', 'mountain dew')).toBe(true);
    expect(looksLikeSameProduct('Mountain  Dew', 'Mountain Dew')).toBe(true);
    expect(looksLikeSameProduct('Mountain-Dew', 'Mountain Dew')).toBe(true);
  });

  it('folds a single-character typo in a substantial word onto the same product', () => {
    expect(looksLikeSameProduct('Mountian Dew', 'Mountain Dew')).toBe(true); // transposition
    expect(looksLikeSameProduct('Ensure Vanila', 'Ensure Vanilla')).toBe(true); // dropped letter
    expect(looksLikeSameProduct('Chlorox Wipes', 'Clorox Wipes')).toBe(true); // inserted letter
  });

  it('never merges across differing size / dose / percent / count tokens', () => {
    expect(looksLikeSameProduct('Milk 1%', 'Milk 2%')).toBe(false);
    expect(looksLikeSameProduct('Water 500ml', 'Water 750ml')).toBe(false);
    expect(looksLikeSameProduct('Ibuprofen 200mg', 'Ibuprofen 400mg')).toBe(false);
    expect(looksLikeSameProduct('Gloves 100ct', 'Gloves 200ct')).toBe(false);
  });

  it('keeps clearly distinct products apart (short grade tokens, added descriptors, flavors, short words)', () => {
    expect(looksLikeSameProduct('AA Batteries', 'AAA Batteries')).toBe(false); // battery grade
    expect(looksLikeSameProduct('Mountain Dew', 'Mountain Dew Soda')).toBe(false); // added word
    expect(looksLikeSameProduct('Mountain Dew Soda', 'Mountain Dew Cola')).toBe(false); // flavor
    expect(looksLikeSameProduct('Sock', 'Sack')).toBe(false); // too short to fuzz
    expect(looksLikeSameProduct('Apple Juice', 'Grape Juice')).toBe(false);
  });
});

const canonical = (over: Partial<CanonicalItem> & { id: string }): CanonicalItem => ({
  canonical_name: 'x',
  alt_names: [],
  category: null,
  unit_of_measure: null,
  ...over,
});

describe('findSimilarCanonical', () => {
  it('returns a near-duplicate canonical by canonical_name', () => {
    const list = [canonical({ id: 'c-mtn', canonical_name: 'Mountain Dew' })];
    expect(findSimilarCanonical('Mountian Dew', list)?.id).toBe('c-mtn');
  });

  it('matches on an alt name too', () => {
    const list = [
      canonical({ id: 'c-1', canonical_name: 'Diet Mountain Dew', alt_names: ['mountain dew'] }),
    ];
    expect(findSimilarCanonical('mountian dew', list)?.id).toBe('c-1');
  });

  it('returns null when nothing is close enough', () => {
    const list = [canonical({ id: 'c-1', canonical_name: 'Sprite' })];
    expect(findSimilarCanonical('Mountain Dew', list)).toBeNull();
  });
});
