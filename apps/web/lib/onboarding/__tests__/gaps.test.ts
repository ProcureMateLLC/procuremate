import { describe, it, expect } from 'vitest';
import { findGaps, needsTopUp, GAP_TOPUP_THRESHOLD } from '../gaps';

const staples = [
  { itemKey: 'gloves', itemName: 'Exam gloves' },
  { itemKey: 'masks', itemName: 'Face masks' },
  { itemKey: 'floss', itemName: 'Dental floss' },
];

describe('findGaps', () => {
  it('returns staples that were not captured', () => {
    const gaps = findGaps(staples, ['Exam gloves']);
    expect(gaps.map((g) => g.itemName)).toEqual(['Face masks', 'Dental floss']);
    expect(gaps[0]?.source).toBe('library');
    expect(gaps[0]?.itemKey).toBe('masks');
  });

  it('treats a more specific captured name as covering the staple', () => {
    const gaps = findGaps(staples, ['Nitrile exam gloves', 'Surgical face masks']);
    expect(gaps.map((g) => g.itemName)).toEqual(['Dental floss']);
  });

  it('ignores case, punctuation, and trailing plurals', () => {
    const gaps = findGaps(staples, ['EXAM GLOVE', 'face-mask', 'Dental Floss']);
    expect(gaps).toEqual([]);
  });

  it('does not treat a partial word overlap as coverage', () => {
    const gaps = findGaps(staples, ['Glove box liner']);
    expect(gaps.map((g) => g.itemKey)).toContain('gloves');
  });

  it('returns every staple when nothing was captured', () => {
    expect(findGaps(staples, [])).toHaveLength(3);
  });

  it('handles blank and whitespace captured names without matching everything', () => {
    expect(findGaps(staples, ['', '   '])).toHaveLength(3);
  });

  it('covers a staple ending in s (singular) when captured with plural form', () => {
    // "Safety glass" (singular) should be covered by "Safety glasses" (plural)
    const glasses = [{ itemKey: 'safety-glass', itemName: 'Safety glass' }];
    const gaps = findGaps(glasses, ['Safety glasses']);
    expect(gaps).toHaveLength(0);
  });

  it('covers a staple with plural ending when captured with singular form', () => {
    // "Safety glasses" (plural) should be covered by "Safety glass" (singular)
    const glasses = [{ itemKey: 'safety-glass', itemName: 'Safety glasses' }];
    const gaps = findGaps(glasses, ['Safety glass']);
    expect(gaps).toHaveLength(0);
  });

  it('handles other s-ending words: "gases" and "gas" stem to same token', () => {
    const gas = [{ itemKey: 'gas', itemName: 'Gases' }];
    const gaps = findGaps(gas, ['Gas']);
    expect(gaps).toHaveLength(0);
  });

  it('handles words ending in "x": "boxes" and "box" stem to same token', () => {
    const box = [{ itemKey: 'box', itemName: 'Boxes' }];
    const gaps = findGaps(box, ['Box']);
    expect(gaps).toHaveLength(0);
  });

  it('handles words ending in "ch": "dishes" and "dish" stem to same token', () => {
    const dish = [{ itemKey: 'dish', itemName: 'Dishes' }];
    const gaps = findGaps(dish, ['Dish']);
    expect(gaps).toHaveLength(0);
  });

  it('handles words ending in "sh": "dishes" via "sh" pattern', () => {
    const brush = [{ itemKey: 'brush', itemName: 'Brushes' }];
    const gaps = findGaps(brush, ['Brush']);
    expect(gaps).toHaveLength(0);
  });

  it('filters stopwords: "the" in staple name does not affect matching', () => {
    // "The Exam gloves" should match "Exam gloves" (stopword "the" is filtered)
    const theGloves = [{ itemKey: 'gloves-the', itemName: 'The Exam gloves' }];
    const gaps = findGaps(theGloves, ['Exam gloves']);
    expect(gaps).toHaveLength(0);
  });

  it('filters stopwords in captured names too', () => {
    // "The Exam gloves" captured should cover "Exam gloves" staple
    const gloves = [{ itemKey: 'gloves', itemName: 'Exam gloves' }];
    const gaps = findGaps(gloves, ['The Exam gloves']);
    expect(gaps).toHaveLength(0);
  });

  it('drops staples that tokenize to nothing (only stopwords)', () => {
    // Staple named only with stopwords should not appear in gaps
    const onlyStopwords = [
      { itemKey: 'a', itemName: 'a' },
      { itemKey: 'the', itemName: 'The' },
      { itemKey: 'the-and', itemName: 'The and' },
    ];
    const gaps = findGaps(onlyStopwords, []);
    expect(gaps).toHaveLength(0);
  });

  it('preserves existing coverage behavior: "Nitrile exam gloves" covers "Exam gloves"', () => {
    const gloves = [{ itemKey: 'gloves', itemName: 'Exam gloves' }];
    const gaps = findGaps(gloves, ['Nitrile exam gloves']);
    expect(gaps).toHaveLength(0);
  });

  it('preserves partial-word rejection: "Glove box liner" does NOT cover "Exam gloves"', () => {
    const gloves = [{ itemKey: 'gloves', itemName: 'Exam gloves' }];
    const gaps = findGaps(gloves, ['Glove box liner']);
    expect(gaps.map((g) => g.itemKey)).toContain('gloves');
  });
});

describe('needsTopUp', () => {
  it('asks for more when the library found too few gaps', () => {
    expect(needsTopUp([])).toBe(true);
    expect(needsTopUp(findGaps(staples, ['Exam gloves', 'Face masks']))).toBe(true);
  });

  it('does not ask when the library already found enough', () => {
    const gaps = findGaps(staples, []);
    expect(gaps.length).toBeGreaterThanOrEqual(GAP_TOPUP_THRESHOLD);
    expect(needsTopUp(gaps)).toBe(false);
  });
});
