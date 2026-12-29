import { describe, expect, it } from 'vitest';
import { containment, identityTokens, isFullyContained } from '../name-tokens';

/**
 * The pairs here are real: predicted names from the 115-image labelled scan and
 * the catalog classes they should or should not resolve to. PM-441 measured the
 * cost of getting this wrong at 38 points of recall.
 */

describe('identityTokens', () => {
  it('keeps the words that name the product', () => {
    expect(identityTokens('Gauze Sponges')).toEqual(['gauze', 'sponge']);
  });

  it('strips a word that is packaging in one product and identity in another', () => {
    // "roll" is packaging in "paper towel roll" and identity in "cotton rolls".
    // No fixed list can tell those apart, so it is stripped from BOTH sides and
    // the pair still resolves — which is the only thing that has to be true.
    expect(identityTokens('Cotton Rolls')).toEqual(['cotton']);
    expect(containment('AllSmiles Premium Cotton Rolls', 'cotton_rolls')).toBe(1);
  });

  it('singularizes every word, not just the last', () => {
    // normalizeItemName only singularizes the trailing word, which is why this
    // module exists: "gloves box" and "glove boxes" must reduce alike.
    expect(identityTokens('Gloves Boxes')).toEqual(['glove']);
    expect(identityTokens('glove box')).toEqual(['glove']);
  });

  it('drops packaging words', () => {
    expect(identityTokens('Gauze Sponges Box')).toEqual(['gauze', 'sponge']);
    expect(identityTokens('Cup Pack')).toEqual(['cup']);
  });

  it('drops sizes and measures', () => {
    expect(identityTokens('Nitrile Exam Gloves Medium 100ct')).toEqual([
      'nitrile',
      'exam',
      'glove',
    ]);
    expect(identityTokens('Gauze Sponges 2x2 200ct')).toEqual(['gauze', 'sponge']);
    expect(identityTokens('Listerine Cool Mint 1.5L')).toEqual(['listerine', 'cool', 'mint']);
  });

  it('returns nothing for a name made only of packaging', () => {
    expect(identityTokens('box of 100')).toEqual([]);
    expect(identityTokens('pack of 12')).toEqual([]);
    expect(identityTokens('')).toEqual([]);
  });

  it('does not drop words that distinguish real products', () => {
    // Colour, flavour and strength are identity, not noise.
    expect(identityTokens('Purple Dental Bibs')).toContain('purple');
    expect(identityTokens('Cool Mint Mouthwash')).toContain('mint');
  });
});

describe('containment', () => {
  it('is 1 when the catalog name is fully inside the scanned name', () => {
    expect(containment('Nitrile Exam Gloves Medium 100ct', 'Exam Gloves')).toBe(1);
    expect(containment('AllSmiles Premium Cotton Rolls', 'Cotton Rolls')).toBe(1);
    expect(containment('Listerine Cool Mint Mouthwash', 'Mouthwash')).toBe(1);
  });

  it('sees through packaging on either side', () => {
    // "gloves_box" is a catalog class; the scan never says "box".
    expect(containment('Powder Free Nitrile Examination Gloves', 'gloves_box')).toBe(1);
    expect(containment('Plastic Cups', 'cup_pack')).toBe(1);
    expect(containment('Saliva Ejectors', 'saliva_ejector_pack')).toBe(1);
  });

  it('is a fraction when only some words are present', () => {
    expect(containment('Dental Needles 27G', 'needle_tip_box')).toBe(0.5);
  });

  it('is 0 when nothing matches', () => {
    expect(containment('Sterilization Pouches', 'Cotton Rolls')).toBe(0);
  });

  it('is null when either side carries no identity', () => {
    expect(containment('Nitrile Gloves', 'box of 100')).toBeNull();
    expect(containment('pack', 'Cotton Rolls')).toBeNull();
  });

  it('is asymmetric, because the scan is the longer name', () => {
    expect(containment('Nitrile Exam Gloves Medium 100ct', 'Exam Gloves')).toBe(1);
    expect(containment('Exam Gloves', 'Nitrile Exam Gloves Medium 100ct')).toBeLessThan(1);
  });
});

describe('isFullyContained', () => {
  it('accepts the real matches the old exact tiers missed', () => {
    // Every one of these was scored a MISS by the strict matcher on the labelled
    // set, and every one is the right product.
    const pairs: [string, string][] = [
      ['Nitrile Examination Gloves', 'gloves_box'],
      ['Sensitive Face Mask with Ear Loops', 'mask_box'],
      ['Saliva Ejectors', 'saliva_ejector_pack'],
      ['Hydrogen Peroxide Topical Solution', 'hydrogen_peroxide'],
      ['Purple Dental Bibs', 'bib_stack'],
      ['Dental Burs', 'bur_pack'],
      ['AllSmiles Premium Cotton Rolls', 'cotton_rolls'],
      ['Composite Capsules', 'composite'],
    ];
    for (const [scanned, candidate] of pairs) {
      expect(isFullyContained(scanned, candidate), `${scanned} -> ${candidate}`).toBe(true);
    }
  });

  it('rejects the near-misses that would be wrong', () => {
    // Same aisle, different product. These are the ones a synonym dictionary
    // gets wrong and containment gets right.
    const pairs: [string, string][] = [
      ['Gutta Percha Points', 'endo_file_pack'],
      ['ValuLine Light Body Impression Material', 'temp_crown_material'],
      ['Sterilization Pouches', 'gloves_box'],
      ['Dental Needles 27G', 'needle_tip_box'],
      ['Prophy Angles', 'Prophy_paste'],
    ];
    for (const [scanned, candidate] of pairs) {
      expect(isFullyContained(scanned, candidate), `${scanned} -> ${candidate}`).toBe(false);
    }
  });

  it('does not let a bare packaging name match everything', () => {
    // If packaging stripping left "box" as a candidate's only token it would be
    // contained in half the catalog. It has to score null, not 1.
    expect(isFullyContained('Nitrile Exam Gloves', 'Box')).toBe(false);
  });
});
