import { describe, it, expect } from 'vitest';
import { normalizeProductName } from '../normalize-product-name';

/**
 * PM-412 acceptance fixture: eleven ways the photo-scan model has named the
 * same four real glove products (phrasing, casing, punctuation, word-order,
 * size/count-token, and hedging drift only — no real variant differences
 * between members of the same group). The normalizer must collapse these to
 * exactly the four real identities and no further.
 */
const GLOVE_VARIANTS = [
  // Real product 1: nitrile exam gloves, Medium, 100-count (5 phrasings)
  'Nitrile Exam Gloves, Medium, 100ct',
  'nitrile examination gloves size m 100 ct',
  'Medium Nitrile Exam Gloves (Box of 100)',
  'Nitrile exam gloves - Med - 100-count',
  'Nitrile Examination Gloves, Size M, 100 count',
  // Real product 2: nitrile exam gloves, Large, 100-count (2 phrasings)
  'Nitrile Exam Gloves Large 100ct',
  'nitrile examination gloves, size L (100 ct)',
  // Real product 3: nitrile exam gloves, Medium, 300-count (2 phrasings)
  'Nitrile Exam Gloves Medium 300ct',
  'nitrile exam gloves size m, 300 count',
  // Real product 4: nitrile exam gloves, no size/count visible (2 phrasings)
  'Nitrile Examination Gloves',
  'Nitrile Exam Gloves or Protective Gloves',
];

describe('normalizeProductName', () => {
  it('normalizes long whitespace runs before checking hedged names', () => {
    expect(normalizeProductName(`Soap${' '.repeat(100_000)}Bar`)).toBe('Soap Bar');
    expect(normalizeProductName(`Soap${' '.repeat(100_000)}or Shampoo`)).toBe('Soap');
  });

  describe('casing / whitespace / punctuation drift', () => {
    it('title-cases and collapses whitespace', () => {
      expect(normalizeProductName('  nitrile   exam  gloves ')).toBe('Nitrile Exam Gloves');
      expect(normalizeProductName('NITRILE EXAM GLOVES')).toBe('Nitrile Exam Gloves');
    });

    it('collapses punctuation-only differences (commas, dashes, parens)', () => {
      const want = 'Sterilization Pouches Self Sealing';
      expect(normalizeProductName('Sterilization Pouches, Self-Sealing')).toBe(want);
      expect(normalizeProductName('sterilization pouches (self sealing)')).toBe(want);
    });

    it('preserves mixed-case brand/model tokens instead of flattening them', () => {
      expect(normalizeProductName('AllSmiles latex gloves')).toBe('AllSmiles Latex Gloves');
      expect(normalizeProductName('iTero Lumina scanner sleeves')).toBe(
        'iTero Lumina Scanner Sleeves',
      );
    });
  });

  describe('count-token normalization', () => {
    it.each([
      ['Nitrile Gloves Medium 100ct', 'Nitrile Gloves Medium 100ct'],
      ['Nitrile Gloves Medium 100 ct', 'Nitrile Gloves Medium 100ct'],
      ['Nitrile Gloves Medium 100-count', 'Nitrile Gloves Medium 100ct'],
      ['Nitrile Gloves Medium 100 count', 'Nitrile Gloves Medium 100ct'],
      ['Nitrile Gloves Medium box of 100', 'Nitrile Gloves Medium 100ct'],
      ['Nitrile Gloves Medium pack of 100', 'Nitrile Gloves Medium 100ct'],
    ])('normalizes %j to %j', (input, want) => {
      expect(normalizeProductName(input)).toBe(want);
    });

    it('leaves bare numbers and dimension/dose tokens alone (never invents a count)', () => {
      expect(normalizeProductName('gauze sponges 2x2')).toBe('Gauze Sponges 2x2');
      expect(normalizeProductName('ibuprofen 200mg')).toBe('Ibuprofen 200mg');
      expect(normalizeProductName('trash bags 55')).toBe('Trash Bags 55');
    });
  });

  describe('size-token normalization', () => {
    it.each([
      ['nitrile gloves size m', 'Nitrile Gloves Medium'],
      ['nitrile gloves size M', 'Nitrile Gloves Medium'],
      ['nitrile gloves med', 'Nitrile Gloves Medium'],
      ['nitrile gloves medium', 'Nitrile Gloves Medium'],
      ['nitrile gloves size s', 'Nitrile Gloves Small'],
      ['nitrile gloves extra large', 'Nitrile Gloves XL'],
      ['nitrile gloves xl', 'Nitrile Gloves XL'],
    ])('normalizes %j to %j', (input, want) => {
      expect(normalizeProductName(input)).toBe(want);
    });

    it('does NOT treat bare single letters as sizes without a "size" marker', () => {
      // "l" here is part of a product name, not a size token
      expect(normalizeProductName('l-theanine capsules')).toBe('L Theanine Capsules');
    });

    it('leaves an unrecognized "size N" pair intact', () => {
      expect(normalizeProductName('surgical gloves size 7')).toBe('Surgical Gloves Size 7');
    });
  });

  describe('canonical word order (core → size → count)', () => {
    it('moves a leading size to its fixed slot', () => {
      expect(normalizeProductName('Medium Nitrile Exam Gloves 100ct')).toBe(
        'Nitrile Exam Gloves Medium 100ct',
      );
    });

    it('orders size before count regardless of input order', () => {
      expect(normalizeProductName('nitrile gloves 100ct medium')).toBe(
        'Nitrile Gloves Medium 100ct',
      );
    });
  });

  describe('hedging and filler', () => {
    it('keeps only the first alternative of a hedged "X or Y" name', () => {
      expect(normalizeProductName('Exam Gloves or Protective Gloves')).toBe('Exam Gloves');
      expect(normalizeProductName('Purple Exam Gloves or Protective Supplies')).toBe(
        'Purple Exam Gloves',
      );
    });

    it('strips packaging filler only when it carries a count', () => {
      expect(normalizeProductName('box of 100 nitrile gloves')).toBe('Nitrile Gloves 100ct');
      // no count attached — "box" may be part of the product identity, keep it
      expect(normalizeProductName('sharps disposal box')).toBe('Sharps Disposal Box');
    });
  });

  describe('synonym drift', () => {
    it('settles curated synonym pairs onto one term', () => {
      expect(normalizeProductName('Nitrile Examination Gloves')).toBe('Nitrile Exam Gloves');
      expect(normalizeProductName('Disinfecting Wipes')).toBe('Disinfectant Wipes');
    });
  });

  describe('never collapses across a real variant difference', () => {
    it('keeps Medium vs Large distinct', () => {
      expect(normalizeProductName('Nitrile Gloves Medium 100ct')).not.toBe(
        normalizeProductName('Nitrile Gloves Large 100ct'),
      );
    });

    it('keeps different counts distinct', () => {
      expect(normalizeProductName('Nitrile Gloves Medium 100ct')).not.toBe(
        normalizeProductName('Nitrile Gloves Medium 300ct'),
      );
    });

    it('keeps a sized name distinct from an unsized one', () => {
      expect(normalizeProductName('Nitrile Gloves Medium')).not.toBe(
        normalizeProductName('Nitrile Gloves'),
      );
    });

    it('keeps material variants distinct (latex vs nitrile)', () => {
      expect(normalizeProductName('AllSmiles Latex Gloves')).not.toBe(
        normalizeProductName('AllSmiles Nitrile Gloves'),
      );
    });

    // Real names from the PM-412 fifty-photo sample
    it('keeps the real Size S / Size M / counted variants from PM-412 distinct', () => {
      const real = [
        'Powder Free Nitrile Examination Gloves, Size S',
        'Powder Free Nitrile Examination Gloves, Size M',
        'Powder Free Nitrile Examination Gloves',
        'Powder Free Nitrile Examination Gloves, Size S 300ct',
        'Powder Free Nitrile Examination Gloves, Size M 300ct',
      ];
      const normalized = real.map(normalizeProductName);
      expect(new Set(normalized).size).toBe(real.length);
      expect(normalized[0]).toBe('Powder Free Nitrile Exam Gloves Small');
      expect(normalized[1]).toBe('Powder Free Nitrile Exam Gloves Medium');
      expect(normalized[3]).toBe('Powder Free Nitrile Exam Gloves Small 300ct');
    });
  });

  describe('PM-412 acceptance: the 11-variant glove fixture', () => {
    it('collapses eleven phrasing variants to the four real products, no further', () => {
      const normalized = GLOVE_VARIANTS.map(normalizeProductName);
      const distinct = new Set(normalized);
      expect(distinct.size).toBeLessThanOrEqual(4);
      expect([...distinct].sort()).toEqual([
        'Nitrile Exam Gloves',
        'Nitrile Exam Gloves Large 100ct',
        'Nitrile Exam Gloves Medium 100ct',
        'Nitrile Exam Gloves Medium 300ct',
      ]);
    });
  });

  describe('degenerate input', () => {
    it('returns an empty string for blank input', () => {
      expect(normalizeProductName('   ')).toBe('');
    });

    it('handles a name that is only a count', () => {
      expect(normalizeProductName('100ct')).toBe('100ct');
    });
  });
});
