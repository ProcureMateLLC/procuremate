import { describe, expect, it } from 'vitest';
import { criticalKpi } from '../critical-kpi';

describe('criticalKpi', () => {
  it('says targets are not configured, and opens Inventory, when no item has a target', () => {
    for (const restockEnabled of [true, false]) {
      expect(
        criticalKpi({ criticalCount: 0, restockEnabled, trackedRows: 12, rowsWithTarget: 0 }),
      ).toEqual({ sub: 'Targets not configured', href: '/inventory' });
    }
  });

  it('never says "Nothing critical" without a single target to measure against', () => {
    expect(
      criticalKpi({ criticalCount: 0, restockEnabled: false, trackedRows: 1, rowsWithTarget: 0 })
        .sub,
    ).not.toBe('Nothing critical');
  });

  it('keeps today’s wording once any item has a target', () => {
    expect(
      criticalKpi({ criticalCount: 0, restockEnabled: true, trackedRows: 12, rowsWithTarget: 3 }),
    ).toEqual({ sub: 'Nothing critical', href: '/buy?filter=critical' });
    expect(
      criticalKpi({ criticalCount: 2, restockEnabled: true, trackedRows: 12, rowsWithTarget: 3 }),
    ).toEqual({ sub: 'Short facility-wide', href: '/buy?filter=critical' });
    expect(
      criticalKpi({ criticalCount: 2, restockEnabled: false, trackedRows: 12, rowsWithTarget: 3 }),
    ).toEqual({ sub: 'Short facility-wide', href: '/inventory' });
  });

  it('keeps today’s wording when there are no rows to judge', () => {
    expect(
      criticalKpi({ criticalCount: 0, restockEnabled: false, trackedRows: 0, rowsWithTarget: 0 }),
    ).toEqual({ sub: 'Nothing critical', href: '/inventory' });
  });
});
