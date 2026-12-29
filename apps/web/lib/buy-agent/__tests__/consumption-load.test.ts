import { describe, expect, it } from 'vitest';
import { fakeSupabase, mixedDecreases } from '@/tests/helpers/fake-supabase';
import { loadEligibleConsumption, loadUnitsUsed } from '../consumption-load';

type Call = [string, ...unknown[]];
interface RecordedQuery {
  table: string;
  columns: string;
  calls: Call[];
}
interface Page {
  data: unknown[] | null;
  error: { message: string } | null;
}

const UNDO_COLUMNS = 'id, undo_of_change_id';
const SINCE = '2026-07-25T00:00:00.000Z';

/** A fake client that serves each read's pages in order and records every filter. */
function fakeSb(pages: { changes?: Page[]; undo?: Page[]; pos?: Page[] }) {
  const queries: RecordedQuery[] = [];
  const served = { changes: 0, undo: 0, pos: 0 };
  const from = (table: string) => {
    if (!['inventory_changes', 'pos_consumption_evidence_v1'].includes(table))
      throw new Error(`unexpected table ${table}`);
    const query: RecordedQuery = { table, columns: '', calls: [] };
    queries.push(query);
    const chain: Record<string, unknown> = {};
    for (const method of ['eq', 'lt', 'gte', 'in', 'not', 'or', 'order', 'limit', 'gt']) {
      chain[method] = (...args: unknown[]) => {
        query.calls.push([method, ...args]);
        return chain;
      };
    }
    chain.select = (columns: string) => {
      query.columns = columns;
      return chain;
    };
    chain.then = (resolve: (page: Page) => unknown, reject: (e: unknown) => unknown) => {
      const kind =
        table === 'pos_consumption_evidence_v1'
          ? 'pos'
          : query.columns === UNDO_COLUMNS
            ? 'undo'
            : 'changes';
      const page = pages[kind]?.[served[kind]++] ?? { data: [], error: null };
      return Promise.resolve(page).then(resolve, reject);
    };
    return chain;
  };
  return { sb: { from } as never, queries };
}

const ok = (data: unknown[]): Page => ({ data, error: null });

function change(id: string, item: string, delta: number, extra: Record<string, unknown> = {}) {
  return {
    id,
    inventory_item_id: item,
    quantity_delta: delta,
    source: 'manual',
    transfer_id: null,
    created_at: '2026-09-01T12:00:00.000Z',
    ...extra,
  };
}

const changeQueries = (queries: RecordedQuery[]) =>
  queries.filter((q) => q.table === 'inventory_changes' && q.columns !== UNDO_COLUMNS);
const undoQueries = (queries: RecordedQuery[]) => queries.filter((q) => q.columns === UNDO_COLUMNS);

describe('loadEligibleConsumption', () => {
  it('reads decreases for the org since the window start, and the whole org without item ids', async () => {
    const { sb, queries } = fakeSb({ changes: [ok([change('c1', 'i1', -2)])] });

    await loadEligibleConsumption(sb, 'org-1', { since: SINCE });

    const [changes] = changeQueries(queries);
    expect(changes?.columns).toBe(
      'id, inventory_item_id, quantity_delta, source, transfer_id, created_at, source_effective_at, source_business_date, is_historical, consumption_subtype, consumption_eligible, consumption_context',
    );
    expect(changes?.calls).toEqual(
      expect.arrayContaining([
        ['eq', 'organization_id', 'org-1'],
        ['lt', 'quantity_delta', 0],
        [
          'or',
          `source_effective_at.gte.${SINCE},and(source_effective_at.is.null,source_business_date.gte.2026-07-25),and(source_effective_at.is.null,source_business_date.is.null,is_historical.eq.false,created_at.gte.${SINCE})`,
        ],
        ['order', 'id', { ascending: true }],
        ['limit', 500],
      ]),
    );
    expect(queries.flatMap((q) => q.calls).some(([m]) => m === 'in')).toBe(false);
  });

  it('narrows both reads to the given items', async () => {
    const { sb, queries } = fakeSb({});

    await loadEligibleConsumption(sb, 'org-1', { since: SINCE, itemIds: ['i1', 'i2'] });

    expect(queries).toHaveLength(3);
    for (const q of queries.filter((q) => q.table === 'inventory_changes')) {
      expect(q.calls).toContainEqual(['in', 'inventory_item_id', ['i1', 'i2']]);
    }
    // The source chain must not hide a changed-item predecessor before normalization.
    expect(queries.find((q) => q.table === 'pos_consumption_evidence_v1')?.calls).toContainEqual([
      'eq',
      'organization_id',
      'org-1',
    ]);
  });

  it('returns nothing, without reading, for an empty item list', async () => {
    const { sb, queries } = fakeSb({});

    const out = await loadEligibleConsumption(sb, 'org-1', { since: SINCE, itemIds: [] });

    expect(out.size).toBe(0);
    expect(queries).toHaveLength(0);
  });

  it('pages past the 1000-row cap, continuing after the last id', async () => {
    const first = Array.from({ length: 500 }, (_, n) =>
      change(`c${String(n).padStart(4, '0')}`, 'i1', -1),
    );
    const { sb, queries } = fakeSb({
      changes: [ok(first), ok([change('c0500', 'i1', -1), change('c0501', 'i2', -1)])],
    });

    const out = await loadEligibleConsumption(sb, 'org-1', { since: SINCE });

    expect(out.get('i1')).toHaveLength(501);
    expect(out.get('i2')).toHaveLength(1);
    const pages = changeQueries(queries);
    expect(pages).toHaveLength(2);
    expect(pages[0]?.calls.some(([m]) => m === 'gt')).toBe(false);
    expect(pages[1]?.calls).toContainEqual(['gt', 'id', 'c0499']);
  });

  it('throws when a page does not move the cursor forward', async () => {
    const stuck = Array.from({ length: 500 }, () => change('c-same', 'i1', -1));
    const { sb } = fakeSb({ changes: [ok(stuck), ok(stuck)] });

    await expect(loadEligibleConsumption(sb, 'org-1', { since: SINCE })).rejects.toThrow(
      'Inventory change read pagination did not advance',
    );
  });

  it('keeps reversals across ingestion timelines and leaves out every undone change', async () => {
    const { sb, queries } = fakeSb({
      changes: [
        ok([
          change('c1', 'i1', -3),
          change('c2', 'i1', -4),
          change('c3', 'i1', -5, { source: 'correction' }),
        ]),
      ],
      undo: [ok([{ id: 'c9', undo_of_change_id: 'c2' }])],
    });

    const out = await loadEligibleConsumption(sb, 'org-1', { since: SINCE });

    const [undo] = undoQueries(queries);
    expect(undo?.calls).toEqual(
      expect.arrayContaining([
        ['eq', 'organization_id', 'org-1'],
        ['not', 'undo_of_change_id', 'is', null],
      ]),
    );
    expect(undo?.calls.some(([method]) => method === 'gte')).toBe(false);
    expect(out.get('i1')?.map((c) => c.quantityDelta)).toEqual([-3]);
  });

  it('never counts a move between rooms and returns the dates as Dates', async () => {
    const { sb } = fakeSb({
      changes: [
        ok([
          change('c1', 'i1', -2),
          change('c2', 'i1', -40, { transfer_id: 't1', source: 'internal_transfer' }),
          change('c3', 'i1', -6, { source: 'transfer' }),
        ]),
      ],
    });

    const end = '2026-10-25T00:00:00.000Z';
    const out = await loadEligibleConsumption(sb, 'org-1', { since: SINCE, until: end });

    expect(out.get('i1')).toEqual([
      {
        quantityDelta: -2,
        createdAt: new Date('2026-09-01T12:00:00.000Z'),
        usage: {
          seriesKey: 'i1',
          precision: 'recorded_local',
          subtype: 'unknown',
          coverage: null,
          window: { start: SINCE, end },
        },
      },
    ]);
  });

  it('rethrows a failed change read', async () => {
    const { sb } = fakeSb({ changes: [{ data: null, error: { message: 'changes down' } }] });

    await expect(loadEligibleConsumption(sb, 'org-1', { since: SINCE })).rejects.toThrow(
      'changes down',
    );
  });

  it('rethrows a failed undo read', async () => {
    const { sb } = fakeSb({ undo: [{ data: null, error: { message: 'undo down' } }] });

    await expect(loadEligibleConsumption(sb, 'org-1', { since: SINCE })).rejects.toThrow(
      'undo down',
    );
  });

  it('does not turn an unavailable POS history read into zero use', async () => {
    const { sb } = fakeSb({ pos: [{ data: null, error: { message: 'POS history unavailable' } }] });
    await expect(loadEligibleConsumption(sb, 'org-1', { since: SINCE })).rejects.toThrow(
      'POS history unavailable',
    );
  });

  it('filters source time instead of upload time, retains day precision and respects tenant scope', async () => {
    const { sb } = fakeSupabase({
      pos_consumption_evidence_v1: [],
      inventory_changes: [
        {
          ...change('past', 'i1', -90),
          organization_id: 'org-1',
          created_at: '2026-10-25T12:00:00Z',
          source_effective_at: '2026-08-01T12:00:00Z',
          is_historical: true,
          consumption_eligible: true,
        },
        {
          ...change('in', 'i1', -4),
          organization_id: 'org-1',
          created_at: '2026-10-25T12:00:00Z',
          source_effective_at: '2026-09-20T12:00:00Z',
          is_historical: true,
          consumption_eligible: true,
        },
        {
          ...change('day', 'i1', -2),
          organization_id: 'org-1',
          created_at: '2026-10-25T12:00:00Z',
          source_business_date: '2026-09-21',
          is_historical: true,
          consumption_eligible: true,
        },
        {
          ...change('undated', 'i1', -50),
          organization_id: 'org-1',
          created_at: '2026-09-22T12:00:00Z',
          is_historical: true,
          consumption_eligible: true,
        },
        {
          ...change('other', 'i1', -100),
          organization_id: 'org-2',
          source_effective_at: '2026-09-20T12:00:00Z',
        },
      ],
    });
    const actual = await loadEligibleConsumption(sb, 'org-1', {
      since: '2026-09-01T00:00:00Z',
      until: '2026-10-01T00:00:00Z',
    });
    expect(
      actual.get('i1')?.map((c) => ({
        units: -c.quantityDelta,
        at: c.createdAt.toISOString(),
        precision: c.usage?.precision,
      })),
    ).toEqual([
      { units: 2, at: '2026-09-21T00:00:00.000Z', precision: 'date' },
      { units: 4, at: '2026-09-20T12:00:00.000Z', precision: 'instant' },
    ]);
  });
});

describe('loadUnitsUsed', () => {
  it('totals only real consumption per item: no moves, undone takes, corrections or other orgs', async () => {
    const { table } = mixedDecreases('i1', '2026-09-01T12:00:00.000Z');
    const { sb } = fakeSupabase({ pos_consumption_evidence_v1: [], inventory_changes: table });

    const used = await loadUnitsUsed(sb, 'org-1', { since: SINCE });

    expect(used).toEqual(new Map([['i1', 2]]));
  });
});
