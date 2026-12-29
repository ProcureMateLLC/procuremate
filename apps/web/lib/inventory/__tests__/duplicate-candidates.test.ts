import { describe, expect, it } from 'vitest';
import {
  filterDuplicateCandidates,
  DUPLICATE_CANDIDATE_LIMIT,
  DUPLICATE_SIMILARITY_THRESHOLD,
  MERGE_TARGET_SIMILARITY_THRESHOLD,
  type ScoredItem,
} from '../duplicate-candidates';

const item = (displayName: string, score: number, itemId = displayName): ScoredItem => ({
  itemId,
  displayName,
  roomName: null,
  score,
});

describe('filterDuplicateCandidates', () => {
  it('keeps scores at or above the threshold and drops those below', () => {
    const out = filterDuplicateCandidates(
      [item('Sunny D', DUPLICATE_SIMILARITY_THRESHOLD), item('Sprite', 0.54)],
      'Sunnyd',
    );
    expect(out.map((c) => c.displayName)).toEqual(['Sunny D']);
  });

  it('excludes an exact-normalized match (that is an exact hit, not a fuzzy dup)', () => {
    const out = filterDuplicateCandidates([item('sunny d', 0.99)], 'Sunny D');
    expect(out).toEqual([]);
  });

  it('keeps an exact-normalized match when keepExactMatches is set (PM-253 merge picker)', () => {
    const out = filterDuplicateCandidates(
      [item('sunny d', 0.99)],
      'Sunny D',
      DUPLICATE_SIMILARITY_THRESHOLD,
      DUPLICATE_CANDIDATE_LIMIT,
      { keepExactMatches: true },
    );
    expect(out.map((c) => c.displayName)).toEqual(['sunny d']);
    // default (no opts) still drops it — the add-flow behavior is unchanged.
    expect(filterDuplicateCandidates([item('sunny d', 0.99)], 'Sunny D')).toEqual([]);
  });

  it('keeps a real typo variant', () => {
    const out = filterDuplicateCandidates([item('Sunny D', 0.6)], 'Sunnyd');
    expect(out.map((c) => c.displayName)).toEqual(['Sunny D']);
  });

  it('sorts by score desc, tie-breaking on shorter name then name', () => {
    const out = filterDuplicateCandidates(
      [item('Coca-Cola Zero', 0.7), item('Coca-Cola', 0.9), item('Coke Zero', 0.7)],
      'Cocacola',
    );
    expect(out.map((c) => c.displayName)).toEqual(['Coca-Cola', 'Coke Zero', 'Coca-Cola Zero']);
  });

  it('caps the result at the limit', () => {
    const many = Array.from({ length: 8 }, (_, i) => item(`Item ${i}`, 0.6 + i * 0.01, `i-${i}`));
    expect(filterDuplicateCandidates(many, 'Widget')).toHaveLength(5);
    expect(filterDuplicateCandidates(many, 'Widget', 0.55, 3)).toHaveLength(3);
  });

  it('returns an empty array for no candidates', () => {
    expect(filterDuplicateCandidates([], 'Anything')).toEqual([]);
  });
});

describe('MERGE_TARGET_SIMILARITY_THRESHOLD', () => {
  it('admits the compound-vs-spaced twin the add-flow threshold excludes', () => {
    // similarity('sunnyd', 'sunny d') = 0.5 on pg_trgm — the flagship PM-253 pair.
    const twin = { itemId: 'a', displayName: 'Sunny D', roomName: null, score: 0.5 };
    expect(
      filterDuplicateCandidates([twin], 'SunnyD', MERGE_TARGET_SIMILARITY_THRESHOLD, 5, {
        keepExactMatches: true,
      }),
    ).toEqual([twin]);
    expect(filterDuplicateCandidates([twin], 'SunnyD')).toEqual([]);
  });
});
