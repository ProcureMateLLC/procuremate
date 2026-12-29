import { describe, it, expect } from 'vitest';
import { pluralizeUnit } from '../units';

describe('pluralizeUnit', () => {
  it('pluralizes a singular unit', () => {
    expect(pluralizeUnit('case', 2)).toBe('cases');
    expect(pluralizeUnit('box', 2)).toBe('boxes');
    expect(pluralizeUnit('brush', 2)).toBe('brushes');
    expect(pluralizeUnit('pantry', 2)).toBe('pantries');
  });

  it('leaves a singular unit alone at one', () => {
    expect(pluralizeUnit('case', 1)).toBe('case');
    expect(pluralizeUnit('box', 1)).toBe('box');
  });

  it('falls back to unit/units when no unit is set', () => {
    expect(pluralizeUnit(null, 1)).toBe('unit');
    expect(pluralizeUnit(undefined, 4)).toBe('units');
    expect(pluralizeUnit('  ', 4)).toBe('units');
  });

  it('keeps invariant units as-is', () => {
    expect(pluralizeUnit('each', 4)).toBe('each');
    expect(pluralizeUnit('ea', 4)).toBe('ea');
  });

  // The bug Julia hit: users type the unit already plural ("boxes", "packs"),
  // and the old rule appended -es/-s on top -> "boxeses" / "packses".
  describe('a unit typed already-plural is not pluralized twice', () => {
    it('does not produce boxeses / packses', () => {
      expect(pluralizeUnit('boxes', 12)).toBe('boxes');
      expect(pluralizeUnit('packs', 12)).toBe('packs');
    });

    it('handles the other already-plural units people type', () => {
      expect(pluralizeUnit('cases', 3)).toBe('cases');
      expect(pluralizeUnit('bags', 3)).toBe('bags');
      expect(pluralizeUnit('brushes', 3)).toBe('brushes');
      expect(pluralizeUnit('batteries', 3)).toBe('batteries');
    });

    it('shows the singular when a plural-typed unit lands on one', () => {
      expect(pluralizeUnit('boxes', 1)).toBe('box');
      expect(pluralizeUnit('packs', 1)).toBe('pack');
    });

    it('is stable — pluralizing an already-plural result changes nothing', () => {
      expect(pluralizeUnit(pluralizeUnit('box', 2), 2)).toBe('boxes');
    });
  });

  // Singular words that merely END in s/z must still pluralize normally, or the
  // fix for boxeses would break them the other way.
  describe('singular units that look plural', () => {
    it('pluralizes a true singular ending in -ss', () => {
      expect(pluralizeUnit('glass', 2)).toBe('glasses');
      expect(pluralizeUnit('glass', 1)).toBe('glass');
    });

    it('leaves short units that end in -s alone', () => {
      expect(pluralizeUnit('gas', 1)).toBe('gas');
      expect(pluralizeUnit('pcs', 4)).toBe('pcs');
      expect(pluralizeUnit('lbs', 4)).toBe('lbs');
      expect(pluralizeUnit('oz', 4)).toBe('oz');
    });
  });

  it('preserves the casing the user typed', () => {
    expect(pluralizeUnit('Box', 2)).toBe('Boxes');
    expect(pluralizeUnit('Boxes', 2)).toBe('Boxes');
  });
});
