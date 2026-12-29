import { describe, it, expect } from 'vitest';
import type { ItemStatus } from '@/lib/inventory/status';
import { severityOf, buildLocationRollups, type LocationItem } from '../aggregate';

function item(partial: Partial<LocationItem> & { id: string; status: ItemStatus }): LocationItem {
  return {
    name: partial.name ?? partial.id,
    catKey: partial.catKey ?? 'other',
    category: partial.category ?? null,
    unit: partial.unit ?? '',
    productKey: partial.productKey ?? partial.name ?? partial.id,
    canonicalItemId: partial.canonicalItemId ?? null,
    locationId: partial.locationId ?? 'loc-a',
    locationName: partial.locationName ?? 'Room A',
    cameraLive: partial.cameraLive ?? false,
    quantity: partial.quantity ?? 0,
    par: partial.par ?? 10,
    reorderPoint: partial.reorderPoint ?? null,
    daysLeft: partial.daysLeft ?? null,
    daysLabel: partial.daysLabel ?? '',
    usagePerWeek: partial.usagePerWeek ?? null,
    ...partial,
  };
}

describe('severity model (§6)', () => {
  it('maps running_low→critical, getting_low→low, others→none', () => {
    expect(severityOf('running_low')).toBe('critical');
    expect(severityOf('getting_low')).toBe('low');
    expect(severityOf('plenty')).toBe('none');
    expect(severityOf('overstocked')).toBe('none');
    expect(severityOf('help_me')).toBe('none');
    // PM-432: unmeasured is calm — it feeds no critical/low rollup.
    expect(severityOf('no_target')).toBe('none');
  });
});

describe('buildLocationRollups (§4.2/§4.3)', () => {
  const locations = [
    { id: 'loc-a', name: 'Room A', cameraLive: true },
    { id: 'loc-b', name: 'Room B', cameraLive: false },
    { id: 'loc-c', name: 'Empty', cameraLive: false },
  ];
  const items = [
    item({ id: '1', status: 'running_low', locationId: 'loc-a' }),
    item({ id: '2', status: 'getting_low', locationId: 'loc-a' }),
    item({ id: '3', status: 'plenty', locationId: 'loc-a' }),
    item({ id: '4', status: 'getting_low', locationId: 'loc-b' }),
  ];

  it('a room of only unmeasured items rolls up calm — no counts, worst none (PM-432)', () => {
    const rolls = buildLocationRollups(
      [
        item({ id: 'u1', status: 'no_target', locationId: 'loc-b', quantity: 0 }),
        item({ id: 'u2', status: 'no_target', locationId: 'loc-b', quantity: 40 }),
      ],
      locations,
    );
    const b = rolls.find((r) => r.locationId === 'loc-b')!;
    expect(b.itemCount).toBe(2);
    expect(b.criticalCount).toBe(0);
    expect(b.lowCount).toBe(0);
    expect(b.belowParCount).toBe(0);
    expect(b.worst).toBe('none');
  });

  it('counts items, below-par, and worst severity per location', () => {
    const rolls = buildLocationRollups(items, locations);
    const a = rolls.find((r) => r.locationId === 'loc-a')!;
    expect(a.itemCount).toBe(3);
    expect(a.belowParCount).toBe(2);
    expect(a.criticalCount).toBe(1);
    expect(a.lowCount).toBe(1);
    expect(a.worst).toBe('critical');
    const c = rolls.find((r) => r.locationId === 'loc-c')!;
    expect(c.itemCount).toBe(0);
    expect(c.worst).toBe('none');
  });

  it('sorts critical locations before low before healthy', () => {
    const order = buildLocationRollups(items, locations).map((r) => r.locationId);
    expect(order).toEqual(['loc-a', 'loc-b', 'loc-c']);
  });

  it('reports par coverage: items with a real reorder_point vs total', () => {
    // loc-a: item 1 has a par set (reorderPoint 5), items 2 & 3 do not.
    const withPars = [
      item({ id: '1', status: 'running_low', locationId: 'loc-a', reorderPoint: 5 }),
      item({ id: '2', status: 'getting_low', locationId: 'loc-a', reorderPoint: null }),
      item({ id: '3', status: 'plenty', locationId: 'loc-a', reorderPoint: 0 }),
      item({ id: '4', status: 'getting_low', locationId: 'loc-b', reorderPoint: 12 }),
    ];
    const rolls = buildLocationRollups(withPars, locations);
    const a = rolls.find((r) => r.locationId === 'loc-a')!;
    expect(a.parSet).toBe(1);
    expect(a.parTotal).toBe(3);
    const b = rolls.find((r) => r.locationId === 'loc-b')!;
    expect(b.parSet).toBe(1);
    expect(b.parTotal).toBe(1);
    const c = rolls.find((r) => r.locationId === 'loc-c')!;
    expect(c.parSet).toBe(0);
    expect(c.parTotal).toBe(0);
  });

  it('with verdicts, a coverable shortfall counts as move (not critical)', () => {
    // Item 1 is running_low in Room A but the engine says it is coverable by a
    // move; item 2 is getting_low (ok verdict) → low. So Room A is 0 critical.
    const verdicts = new Map([
      ['1', 'move' as const],
      ['2', 'ok' as const],
    ]);
    const a = buildLocationRollups(items, locations, verdicts).find(
      (r) => r.locationId === 'loc-a',
    )!;
    expect(a.criticalCount).toBe(0);
    expect(a.moveCount).toBe(1);
    expect(a.lowCount).toBe(1);
    expect(a.belowParCount).toBe(2);
    expect(a.worst).toBe('low'); // move folds into the non-critical tier for sorting
  });

  it('with verdicts, a genuine facility shortage stays critical', () => {
    const verdicts = new Map([['1', 'restock' as const]]);
    const a = buildLocationRollups(items, locations, verdicts).find(
      (r) => r.locationId === 'loc-a',
    )!;
    expect(a.criticalCount).toBe(1);
    expect(a.moveCount).toBe(0);
  });
});
