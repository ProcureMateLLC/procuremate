import { describe, it, expect } from 'vitest';
import { filterMergeTargets } from '../merge-targets';

const cand = (itemId: string, displayName: string, roomName: string | null = null) => ({
  itemId,
  displayName,
  roomName,
  score: 0.8,
});

describe('filterMergeTargets', () => {
  it('drops the source row and its aggregate members', () => {
    const out = filterMergeTargets([cand('a', 'Sunny D'), cand('b', 'SunnyD')], new Set(['a']));
    expect(out.map((t) => t.itemId)).toEqual(['b']);
  });
  it('dedupes same-name candidates from different rooms (order preserved = highest score first)', () => {
    const out = filterMergeTargets(
      [cand('a', 'Sunny D', 'Pantry'), cand('b', 'Sunny D', 'Annex'), cand('c', 'Sunkist')],
      new Set(),
    );
    expect(out.map((t) => t.itemId)).toEqual(['a', 'c']);
  });
  it('returns [] when everything is excluded', () => {
    expect(filterMergeTargets([cand('a', 'X')], new Set(['a']))).toEqual([]);
  });
});
