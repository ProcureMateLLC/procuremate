import { spendReportFixture } from '@/tests/fixtures/spend-metrics';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  loadSpendReport: vi.fn(),
  availableSavings: vi.fn(),
  loadRealizedSavings: vi.fn(),
}));

vi.mock('../spend-metrics-load', () => ({ loadSpendReport: mocks.loadSpendReport }));

vi.mock('@/lib/recommendations/available', () => ({
  availableSavings: mocks.availableSavings,
}));
vi.mock('../realized-savings-load', () => ({
  loadRealizedSavings: mocks.loadRealizedSavings,
}));

import {
  consumptionTable,
  fakeSupabase,
  mixedDecreases,
  type FakeQuery,
} from '@/tests/helpers/fake-supabase';
import { loadHubInput } from '../hub-load';

type Row = Record<string, unknown>;

function stubSb(options: { failTable?: string; rows?: Partial<Record<string, Row[]>> } = {}) {
  const rows = options.rows ?? {};
  const fake = fakeSupabase(
    {
      pos_consumption_evidence_v1: [],
      invoices: rows.invoices ?? [],
      spend_events: rows.spend_events ?? [],
      inventory_changes: consumptionTable(rows.inventory_changes ?? []),
      inventory_items: rows.inventory_items ?? [],
    },
    { failTable: options.failTable },
  );
  return { sb: fake.sb, queries: fake.queries };
}

const callsOf = (queries: FakeQuery[], table: string) =>
  queries.filter((q) => q.table === table).map((q) => q.calls);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.loadSpendReport.mockResolvedValue(spendReportFixture());
  mocks.availableSavings.mockResolvedValue({ recCount: 0, estAnnual: 0 });
  mocks.loadRealizedSavings.mockResolvedValue({ total: 0, monthly: [], byItem: [] });
});

describe('loadHubInput query truth', () => {
  it('uses the canonical spend service and preserves scoped usage reads', async () => {
    const { sb, queries } = stubSb();
    const report = await loadHubInput(sb, 'org-1');
    expect(mocks.loadSpendReport).toHaveBeenCalledWith(sb, 'org-1', expect.any(Date));
    expect(report.spend).toEqual(spendReportFixture());
    expect(callsOf(queries, 'invoices')).toEqual([]);
    expect(callsOf(queries, 'spend_events')).toEqual([]);
    for (const calls of callsOf(queries, 'inventory_changes'))
      expect(calls).toContainEqual(['eq', 'organization_id', 'org-1']);
  });
  it('surfaces spend read failure rather than a false zero', async () => {
    mocks.loadSpendReport.mockRejectedValueOnce(new Error('Spend unavailable'));
    await expect(loadHubInput(stubSb().sb, 'org-1')).rejects.toThrow('Spend unavailable');
  });
  it('surfaces usage read failure', async () => {
    await expect(
      loadHubInput(stubSb({ failTable: 'inventory_changes' }).sb, 'org-1'),
    ).rejects.toThrow('inventory_changes unavailable');
  });

  it('propagates a capped delivery-receipt savings stream', async () => {
    mocks.loadRealizedSavings.mockResolvedValueOnce({
      total: 0,
      monthly: [],
      byItem: [],
      truncated: true,
    });

    await expect(loadHubInput(stubSb().sb, 'org-1')).resolves.toMatchObject({
      truncated: true,
    });
  });
});

describe('loadHubInput usage', () => {
  it('counts only real consumption: a move, an undone take, a correction and another org never count', async () => {
    const { sb } = fakeSupabase({
      pos_consumption_evidence_v1: [],
      invoices: [],
      spend_events: [],
      inventory_changes: mixedDecreases('i1', new Date(Date.now() - 86_400_000).toISOString())
        .table,
      inventory_items: [
        { id: 'i1', organization_id: 'org-1', display_name: 'Gloves', category: 'PPE' },
      ],
    });

    const { usage, truncated } = await loadHubInput(sb, 'org-1');

    expect(usage.units30d).toBe(2);
    expect(usage.coverage).toMatchObject({
      status: 'unknown',
      observedUnits: 2,
      unitsPerDay: null,
    });
    expect(usage.comparablePeriods).toBe(false);
    expect(usage.prevUnits30d).toBe(0);
    expect(usage.monthlyUnits.reduce((a, b) => a + b, 0)).toBe(2);
    expect(usage.items).toEqual([{ name: 'Gloves', units: 2, prevUnits: 0 }]);
    expect(truncated).toBe(false);
  });
});
