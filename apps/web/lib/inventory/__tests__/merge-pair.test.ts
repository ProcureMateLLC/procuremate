import { describe, it, expect } from 'vitest';
import { validateMergePair } from '../merge-pair';

const item = (id: string, canonicalItemId: string | null) => ({ id, canonicalItemId });

describe('validateMergePair', () => {
  it('accepts two distinct-canonical items and returns their canonical ids', () => {
    expect(validateMergePair(item('i1', 'c1'), item('i2', 'c2'))).toEqual({
      ok: true,
      loserCanonicalId: 'c1',
      survivorCanonicalId: 'c2',
    });
  });
  it('rejects a missing item (not found / other org — RLS returns nothing)', () => {
    expect(validateMergePair(null, item('i2', 'c2')).ok).toBe(false);
    expect(validateMergePair(item('i1', 'c1'), null).ok).toBe(false);
  });
  it('rejects merging an item into itself', () => {
    expect(validateMergePair(item('i1', 'c1'), item('i1', 'c1')).ok).toBe(false);
  });
  it('rejects help-me items (no canonical)', () => {
    expect(validateMergePair(item('i1', null), item('i2', 'c2')).ok).toBe(false);
    expect(validateMergePair(item('i1', 'c1'), item('i2', null)).ok).toBe(false);
  });
  it('rejects two rows of the same product (nothing to merge)', () => {
    const res = validateMergePair(item('i1', 'c1'), item('i2', 'c1'));
    expect(res).toEqual({ ok: false, reason: 'These are already the same product.' });
  });
});
