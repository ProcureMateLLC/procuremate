import { describe, expect, it } from 'vitest';
import { disposableQaCatalogIds } from '../../e2e/helpers/qa-catalog-cleanup';

// add-stock.spec saves through the real resolver, which title-cases the name.
const photoSoap = { id: 'c-photo', canonical_name: 'Qa Photo Soap Mh5x2k1a', vertical: 'other' };
// argus.spec seeds through ensureQaItem, which stores the name as given.
const bandages = {
  id: 'c-bandages',
  canonical_name: 'QA Argus Bandages mh5x2k1a',
  vertical: 'other',
};

const names = ['QA Photo Soap mh5x2k1a', 'QA Argus Bandages mh5x2k1a'];

describe('disposableQaCatalogIds', () => {
  it("deletes the spec's own catalog rows, whatever case the add path saved them in", () => {
    expect(disposableQaCatalogIds([photoSoap, bandages], names, new Set())).toEqual([
      'c-photo',
      'c-bandages',
    ]);
  });

  it('keeps a row an inventory row anywhere still uses', () => {
    expect(disposableQaCatalogIds([photoSoap, bandages], names, new Set(['c-photo']))).toEqual([
      'c-bandages',
    ]);
  });

  it('keeps a real product the add path resolved a spec item onto', () => {
    const gloves = { id: 'c-gloves', canonical_name: 'Nitrile Gloves', vertical: 'other' };

    expect(disposableQaCatalogIds([gloves], names, new Set())).toEqual([]);
  });

  it('matches the whole name, never a longer one that starts with it', () => {
    const longer = { ...photoSoap, canonical_name: 'QA Photo Soap mh5x2k1a refill' };

    expect(disposableQaCatalogIds([longer], names, new Set())).toEqual([]);
  });

  it("keeps a row outside the QA org's vertical", () => {
    const pharmacy = { ...photoSoap, vertical: 'pharmacy' };

    expect(disposableQaCatalogIds([pharmacy], names, new Set())).toEqual([]);
  });
});
