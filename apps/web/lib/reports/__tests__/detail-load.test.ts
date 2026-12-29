import { spendReportFixture } from '@/tests/fixtures/spend-metrics';
const mock = vi.hoisted(() => ({ loadSpendReport: vi.fn() }));
vi.mock('../spend-metrics-load', () => ({ loadSpendReport: mock.loadSpendReport }));
import { describe, expect, it, vi } from 'vitest';
import {
  changeRow,
  consumptionTable,
  fakeSupabase,
  mixedDecreases,
} from '@/tests/helpers/fake-supabase';
import { loadSpendDetail, loadUsageDetail } from '../detail-load';

it('uses the same canonical scoped report as the hub', async () => {
  const { sb, queries } = fakeSupabase({ pos_consumption_evidence_v1: [] });
  const report = spendReportFixture();
  mock.loadSpendReport.mockResolvedValueOnce(report);
  expect(await loadSpendDetail(sb, 'org-1')).toBe(report);
  expect(mock.loadSpendReport).toHaveBeenCalledWith(sb, 'org-1');
  expect(queries).toEqual([]);
});

const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

const gloves = {
  id: 'i1',
  organization_id: 'org-1',
  display_name: 'Gloves',
  category: 'PPE',
  unit_cost: 3,
};

describe('loadUsageDetail', () => {
  it('counts only real consumption: a move, an undone take, a correction and another org never count', async () => {
    const { sb } = fakeSupabase({
      pos_consumption_evidence_v1: [],
      inventory_changes: mixedDecreases('i1', daysAgo(2)).table,
      inventory_items: [gloves],
    });

    const detail = await loadUsageDetail(sb, 'org-1');

    expect(detail.units30d).toBe(2);
    expect(detail.coverage).toMatchObject({
      status: 'unknown',
      observedUnits: 2,
      unitsPerDay: null,
    });
    expect(detail.comparablePeriods).toBe(false);
    expect(detail.prevUnits30d).toBe(0);
    expect(detail.monthlyUnits.reduce((a, b) => a + b, 0)).toBe(2);
    expect(detail.topItems).toEqual([{ name: 'Gloves', category: 'PPE', qty: 2, spend: 6 }]);
    expect(detail.spend30d).toBe(6);
  });

  it('puts use from 30 to 60 days ago in the previous window', async () => {
    const { sb } = fakeSupabase({
      pos_consumption_evidence_v1: [],
      inventory_changes: consumptionTable([changeRow('c1', 'i1', -4, { created_at: daysAgo(45) })]),
      inventory_items: [gloves],
    });

    const detail = await loadUsageDetail(sb, 'org-1');

    expect(detail.units30d).toBe(0);
    expect(detail.prevUnits30d).toBe(4);
    expect(detail.topItems).toEqual([]);
  });
});
