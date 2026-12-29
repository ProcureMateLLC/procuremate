import { describe, it, expect } from 'vitest';
import { applyMode, buildSearchHint, type ModeContext } from '../modes';
import type { ItemToResearch } from '../compute';

function item(id: string, overrides: Partial<ItemToResearch> = {}): ItemToResearch {
  return {
    id,
    canonicalItemId: null,
    displayName: `Item ${id}`,
    category: null,
    identifiers: [],
    currentUnitPrice: 10,
    quantityOnHand: 5,
    ...overrides,
  };
}

function ctx(
  urgency: Record<string, 'low' | 'medium' | 'high' | 'critical'> = {},
  existingVendorIds: string[] = [],
): ModeContext {
  return {
    urgencyByItem: new Map(Object.entries(urgency)),
    existingVendorItemIds: new Set(existingVendorIds),
  };
}

describe('applyMode — smart', () => {
  it('puts critical items before low items', () => {
    const items = [item('low'), item('critical')];
    const result = applyMode(items, 'smart', ctx({ critical: 'critical', low: 'low' }));
    expect(result[0]!.id).toBe('critical');
  });

  it('breaks ties with existing vendor relationship', () => {
    const items = [item('no-vendor'), item('has-vendor')];
    const result = applyMode(items, 'smart', ctx({}, ['has-vendor']));
    expect(result[0]!.id).toBe('has-vendor');
  });

  it('does not mutate the original array', () => {
    const items = [item('a'), item('b')];
    applyMode(items, 'smart', ctx());
    expect(items[0]!.id).toBe('a');
  });
});

describe('applyMode — cheapest', () => {
  it('puts higher-priced items first (bigger absolute saving potential)', () => {
    const items = [
      item('cheap', { currentUnitPrice: 2 }),
      item('pricey', { currentUnitPrice: 50 }),
    ];
    const result = applyMode(items, 'cheapest', ctx());
    expect(result[0]!.id).toBe('pricey');
  });
});

describe('applyMode — consolidated', () => {
  it('puts items with existing vendor relationships first', () => {
    const items = [item('new'), item('known')];
    const result = applyMode(items, 'consolidated', ctx({}, ['known']));
    expect(result[0]!.id).toBe('known');
  });

  it('breaks ties with urgency', () => {
    const items = [item('a'), item('b')];
    const result = applyMode(items, 'consolidated', ctx({ b: 'high' }, ['a', 'b']));
    expect(result[0]!.id).toBe('b');
  });
});

describe('buildSearchHint', () => {
  it('returns a non-empty string for every mode with no vendors', () => {
    expect(buildSearchHint('smart', []).length).toBeGreaterThan(10);
    expect(buildSearchHint('cheapest', []).length).toBeGreaterThan(10);
    expect(buildSearchHint('consolidated', []).length).toBeGreaterThan(10);
  });

  it('includes vendor names when vendors are provided', () => {
    const vendors = [{ name: 'Sysco', website: null, tier: 1 }];
    expect(buildSearchHint('cheapest', vendors)).toContain('Sysco');
  });

  it('consolidated excludes tier 2 and 3 vendors', () => {
    const vendors = [
      { name: 'Sysco', website: null, tier: 1 },
      { name: 'Amazon Business', website: null, tier: 3 },
    ];
    const hint = buildSearchHint('consolidated', vendors);
    expect(hint).toContain('Sysco');
    expect(hint).not.toContain('Amazon Business');
  });

  it('cheapest includes all tiers', () => {
    const vendors = [
      { name: 'Sysco', website: null, tier: 1 },
      { name: 'Amazon Business', website: null, tier: 3 },
    ];
    const hint = buildSearchHint('cheapest', vendors);
    expect(hint).toContain('Sysco');
    expect(hint).toContain('Amazon Business');
  });
});
