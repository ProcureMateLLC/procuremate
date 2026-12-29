import { describe, expect, it, vi } from 'vitest';
import { loadAllSpendFactsV1, loadSpendMetricsV1, loadSpendReport } from '../spend-metrics-load';
import {
  spendFactFixture,
  spendMetricFixture,
  goldenSpendFacts,
  SPEND_ORG,
} from '@/tests/fixtures/spend-metrics';
import { groupSpendAmounts, spendFactsCsv, type SpendRequest } from '../spend-metrics';

const scope = spendMetricFixture().request;
const client = (rpc: ReturnType<typeof vi.fn>) => ({ rpc }) as never;

describe('spend service IO', () => {
  it('validates the RPC response scope, facts and totals rather than trusting shape alone', async () => {
    for (const invalid of [
      { ...spendMetricFixture(), organizationId: '10000000-0000-4000-8000-000000000001' },
      { ...spendMetricFixture(), request: { ...scope, end: '2026-10-01' } },
      { ...spendMetricFixture(), coverage: { ...spendMetricFixture().coverage, factCount: 1 } },
      null,
    ]) {
      await expect(
        loadSpendMetricsV1(
          client(vi.fn().mockResolvedValue({ data: invalid, error: null })),
          SPEND_ORG,
          scope,
        ),
      ).rejects.toThrow('could not be verified');
    }
  });
  it('keeps errors and changed snapshots visible', async () => {
    for (const code of ['XX000', '42501', '40001']) {
      await expect(
        loadSpendMetricsV1(
          client(vi.fn().mockResolvedValue({ data: null, error: { code } })),
          SPEND_ORG,
          scope,
        ),
      ).rejects.toMatchObject({ code });
    }
  });
  it.each(['PT409', '40001'])('explains the stale snapshot for database code %s', async (code) => {
    await expect(
      loadSpendMetricsV1(
        client(vi.fn().mockResolvedValue({ data: null, error: { code } })),
        SPEND_ORG,
        scope,
      ),
    ).rejects.toMatchObject({
      code: code === 'PT409' ? 'snapshot_changed' : code,
      message: 'Spend changed. Reload the report before continuing.',
    });
  });
  it('passes explicit calendar windows and separate lifecycle bases for every report', async () => {
    const rpc = vi.fn((_name: string, args: { p_request: SpendRequest }) =>
      Promise.resolve({
        data: spendMetricFixture(
          args.p_request,
          args.p_request.dateBasis === 'purchase_business_date' ? goldenSpendFacts : [],
        ),
        error: null,
      }),
    );
    const report = await loadSpendReport(client(rpc), SPEND_ORG, new Date('2026-09-14T12:00:00Z'));
    expect(rpc).toHaveBeenCalledTimes(5);
    expect(report.current.request).toMatchObject({
      start: '2026-08-16',
      end: '2026-09-15',
      amountBasis: 'gross',
      timezone: 'UTC',
    });
    expect(report.previous.request).toMatchObject({ start: '2026-07-17', end: '2026-08-16' });
    expect(report.monthly.request.start).toBe('2026-04-01');
    expect(report.cash.view).toBe('cash');
    expect(report.commitments.view).toBe('commitment');
  });
  it('reconciles 10,501 paged facts and CSV exactly, retaining unknown units and formula-safe labels', async () => {
    const rows = Array.from({ length: 10501 }, (_, i) =>
      spendFactFixture({
        id: '10000000-0000-4000-8000-' + String(i + 1).padStart(12, '0'),
        amountMinor: '101',
        supplier: '=SUM(1,2)',
        itemName: 'An "exact", product',
      }),
    );
    const all = spendMetricFixture(scope, rows);
    const rpc = vi.fn((_name: string, args: { p_request: SpendRequest }) => {
      const offset = args.p_request.cursor ? Number(args.p_request.cursor.slice(-12)) : 0;
      const facts = rows.slice(offset, offset + args.p_request.pageSize);
      return Promise.resolve({
        data: {
          ...all,
          request: args.p_request,
          facts,
          next:
            offset + facts.length < rows.length ? all.fingerprint + ':' + facts.at(-1)!.id : null,
        },
        error: null,
      });
    });
    const result = await loadAllSpendFactsV1(client(rpc), SPEND_ORG, scope);
    expect(rpc).toHaveBeenCalledTimes(22);
    expect(groupSpendAmounts(result.facts)).toEqual([
      { currency: 'USD', exponent: 2, amountMinor: '1060601' },
    ]);
    const csv = spendFactsCsv(result.metrics, result.facts);
    expect(csv.split('\r\n')).toHaveLength(10503);
    expect(csv).toContain('"\'=SUM(1,2)"');
    expect(csv).toContain('"An ""exact"", product"');
    expect(result.facts.every((fact) => fact.quantity === null)).toBe(true);
  });
  it('does not publish an export whose later page failed or repeated a fact', async () => {
    const rows = Array.from({ length: 501 }, (_, i) =>
      spendFactFixture({ id: '10000000-0000-4000-8000-' + String(i + 1).padStart(12, '0') }),
    );
    const initial = spendMetricFixture(scope, rows);
    const next = initial.fingerprint + ':' + rows[499]!.id;
    for (const failed of [
      { data: null, error: { code: '40001' } },
      { data: null, error: { code: 'PT409' } },
      {
        data: {
          ...initial,
          facts: [rows[0]!],
          request: { ...scope, pageSize: 500, cursor: next },
          next: null,
        },
        error: null,
      },
    ]) {
      const rpc = vi
        .fn()
        .mockResolvedValueOnce({
          data: {
            ...initial,
            facts: rows.slice(0, 500),
            request: { ...scope, pageSize: 500 },
            next,
          },
          error: null,
        })
        .mockResolvedValueOnce(failed);
      await expect(loadAllSpendFactsV1(client(rpc), SPEND_ORG, scope)).rejects.toThrow();
      expect(rpc).toHaveBeenCalledTimes(2);
    }
  });
  it('rejects a nonprogressing page before fetching another page or returning partial data', async () => {
    const initial = spendMetricFixture(scope, [spendFactFixture()]);
    const rpc = vi.fn().mockResolvedValue({
      data: {
        ...initial,
        request: { ...scope, pageSize: 500 },
        facts: [],
        next: initial.fingerprint + ':' + initial.facts[0]!.id,
      },
      error: null,
    });
    await expect(loadAllSpendFactsV1(client(rpc), SPEND_ORG, scope)).rejects.toThrow();
    expect(rpc).toHaveBeenCalledOnce();
  });
  it('rejects a cursor after the claimed final row before fetching beyond the snapshot', async () => {
    const initial = spendMetricFixture(scope, [spendFactFixture()]);
    const rpc = vi.fn().mockResolvedValue({
      data: {
        ...initial,
        request: { ...scope, pageSize: 500 },
        next: initial.fingerprint + ':' + initial.facts[0]!.id,
      },
      error: null,
    });
    await expect(loadAllSpendFactsV1(client(rpc), SPEND_ORG, scope)).rejects.toThrow();
    expect(rpc).toHaveBeenCalledOnce();
  });
});
