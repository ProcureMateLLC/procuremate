import {
  goldenSpendFacts,
  spendMetricFixture,
  spendFactFixture,
} from '@/tests/fixtures/spend-metrics';
import type { SpendMetrics, SpendFact, SpendRequest } from '@/lib/reports/spend-metrics';
import type { ConsumptionAnalysis } from '@/lib/buy-agent/consumption-coverage';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reportsOverviewRead } from '../reports';
import type { ActionContext } from '../index';
import { savingsSummary } from '@/lib/chat/tools/reads';
import { firstOfMonth, monthLabels } from '@/lib/reports/windows';

const ORG = '0a0a0a0a-0000-4000-8000-000000000001';
const OTHER_ORG = '0b0b0b0b-0000-4000-8000-000000000002';

type Row = Record<string, unknown>;

/**
 * Every table the Reports loader reads, with the filters it applies honoured —
 * so the figures below come out of the real hub loader and the real pure
 * builders, not out of a mock of the loader. The spend RPC has an explicit fixture double;
 * its financial semantics and tenant checks are independently covered by pgTAP.
 */
function fakeDb(tables: Record<string, Row[]>, failTable?: string) {
  const reads: { table: string; eq: [string, unknown][] }[] = [];
  const from = (table: string) => {
    let rows = [...(tables[table] ?? [])];
    const read = { table, eq: [] as [string, unknown][] };
    reads.push(read);
    const result = () => ({
      data: rows,
      error: table === failTable ? { message: `${table} unavailable` } : null,
    });
    const query = {
      select: () => query,
      eq: (c: string, v: unknown) => {
        read.eq.push([c, v]);
        rows = rows.filter((r) => r[c] === v);
        return query;
      },
      in: (c: string, v: unknown[]) => ((rows = rows.filter((r) => v.includes(r[c]))), query),
      not: (c: string, _op: 'is', v: null) => (
        (rows = rows.filter((r) => r[c] !== undefined && r[c] !== v)),
        query
      ),
      is: (c: string, v: null) => ((rows = rows.filter((r) => (r[c] ?? null) === v)), query),
      gt: (c: string, v: number | string) => (
        (rows = rows.filter((r) => (r[c] as number | string) > v)),
        query
      ),
      lt: (c: string, v: number) => ((rows = rows.filter((r) => (r[c] as number) < v)), query),
      gte: (c: string, v: string) => ((rows = rows.filter((r) => (r[c] as string) >= v)), query),
      or: () => query,
      order: () => query,
      limit: (n: number) => ((rows = rows.slice(0, n)), query),
      single: () => {
        const r = result();
        return Promise.resolve({ data: r.data[0] ?? null, error: r.error });
      },
      then: (resolve: (value: ReturnType<typeof result>) => unknown) => resolve(result()),
    };
    return query;
  };
  return {
    sb: {
      from,
      rpc: (name: string, args: { p_org: string; p_request: SpendRequest }) => {
        expect(name).toBe('load_spend_metrics_v1');
        expect(args.p_org).toBe(ORG);
        if (failTable === 'spend_events')
          return Promise.resolve({
            data: null,
            error: { code: 'XX000', message: 'spend unavailable' },
          });
        return Promise.resolve({
          data: spendMetricFixture(
            args.p_request,
            args.p_request.dateBasis === 'purchase_business_date'
              ? ((tables.verified_facts ?? []) as unknown as SpendFact[])
              : [],
          ),
          error: null,
        });
      },
    },
    reads,
  };
}

// Local wall-clock dates, because the Reports windows are local midnights.
const at = (month: number, day: number) => new Date(2026, month - 1, day, 9).toISOString();

const invoice = (month: number, day: number, total: number, vendor: string, category: string) => ({
  organization_id: ORG,
  invoice_date: at(month, day),
  total_amount: total,
  vendor_name: vendor,
  category,
});

let changeSeq = 0;
const itemIdFor = (name: string) => `item:${name}`;

/** A take of `qty` of the named PPE item: real consumption. */
const used = (month: number, day: number, qty: number, name: string) => ({
  id: `ch-${String(++changeSeq).padStart(5, '0')}`,
  organization_id: ORG,
  inventory_item_id: itemIdFor(name),
  source: 'manual',
  transfer_id: null,
  quantity_delta: -qty,
  created_at: at(month, day),
  item_name: name,
});

/** The item rows the loader labels usage with, one per item the changes name. */
function itemRows(changes: Row[]): Row[] {
  const names = new Set(changes.map((c) => c.item_name).filter((n) => typeof n === 'string'));
  return [...names].map((name) => ({
    id: itemIdFor(name),
    organization_id: ORG,
    display_name: name,
    category: 'PPE',
    unit_cost: null,
  }));
}

const rec = (id: string, canonical: string, savings: number) => ({
  id,
  organization_id: ORG,
  status: 'active',
  inventory_item_id: `item-${id}`,
  canonical_item_id: canonical,
  urgency_level: 'medium',
  suggested_landed_cost: 10,
  est_annual_savings: savings,
});

function workspace(plan: 'starter' | 'pro', extra: Record<string, Row[]> = {}) {
  return {
    organizations: [{ id: ORG, plan, paid_camera_count: 0 }],
    verified_facts: goldenSpendFacts,
    invoices: [
      invoice(9, 10, 400, 'Medline', 'PPE'),
      invoice(8, 20, 100, 'Costco', 'Food'),
      // The previous 30 days (Jul 16 – Aug 14).
      invoice(8, 1, 250, 'Medline', 'PPE'),
      // Only in the monthly series.
      invoice(5, 5, 80, 'Sysco', 'Food'),
      // Another workspace's invoice: never counted.
      { ...invoice(9, 12, 9999, 'Elsewhere', 'PPE'), organization_id: OTHER_ORG },
    ],
    spend_events: [
      {
        organization_id: ORG,
        source: 'rec_accepted',
        amount: 18.5,
        vendor_name: 'Medline',
        category: 'PPE',
        occurred_at: at(9, 2),
      },
    ],
    inventory_changes: [
      used(9, 5, 30, 'Nitrile Gloves'),
      used(8, 20, 10, 'Nitrile Gloves'),
      used(8, 1, 8, 'Nitrile Gloves'),
      used(9, 1, 4, 'Face Masks'),
    ],
    recommendations: [rec('r-1', 'c-1', 120), rec('r-2', 'c-2', 40)],
    ...extra,
  } as Record<string, Row[]>;
}

function withItems(tables: Record<string, Row[]>): Record<string, Row[]> {
  return { inventory_items: itemRows(tables.inventory_changes ?? []), ...tables };
}

const session = (role: 'owner' | 'manager' | 'staff') =>
  ({
    userId: 'u-1',
    email: 'someone@acme.test',
    organizationId: ORG,
    organizationName: 'Acme',
    vertical: 'nursing_home',
    role,
  }) as ActionContext['session'];

function ctxFor(
  tables: Record<string, Row[]>,
  role: 'owner' | 'manager' | 'staff' = 'manager',
  failTable?: string,
) {
  const db = fakeDb(withItems(tables), failTable);
  const ctx = {
    sb: db.sb,
    session: session(role),
    origin: 'http://test',
  } as unknown as ActionContext;
  return { ctx, db };
}

interface Overview {
  asOf: string;
  windows: {
    last30Days: { from: string; to: string };
    previous30Days: { from: string; to: string };
  };
  usage: {
    unitsLast30Days: number;
    unitsPrevious30Days: number;
    changePct: number | null;
    coverage: ConsumptionAnalysis | null;
    comparablePeriods: boolean;
    topItems: { name: string; unitsLast30Days: number; unitsPrevious30Days: number }[];
    byMonth: { month: string; units: number; monthToDate: boolean }[];
  };
  spend: {
    window: { start: string; end: string };
    current: SpendMetrics;
    previous: SpendMetrics;
    monthly: SpendMetrics;
    cash: SpendMetrics;
    commitments: SpendMetrics;
  } | null;
  suppliers: {
    vendorsLast30Days: number;
    spendLast30Days: SpendMetrics['buckets'];
    cheaperSwapsFound: number;
  } | null;
  notIncluded: string | null;
  incomplete: boolean;
}

async function overview(ctx: ActionContext) {
  const r = await reportsOverviewRead.run(ctx, {});
  return { data: r.data as Overview, resultCount: r.resultCount };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 8, 14, 15, 0, 0));
});
afterEach(() => {
  vi.useRealTimers();
});

describe('reports-overview', () => {
  // The Reports tab and GET /api/mobile/reports admit every role — the plan,
  // not the role, decides what is in it — so the tool carries no role gate.
  it('is a read every role may run', () => {
    expect(reportsOverviewRead.tool.name).toBe('reports-overview');
    expect(reportsOverviewRead.tool.adminOnly).toBeUndefined();
    expect(reportsOverviewRead.tool.inputSchema.safeParse({}).success).toBe(true);
  });

  it('states its windows, so a month so far is never read as a whole month', async () => {
    const { data } = await overview(ctxFor(workspace('pro')).ctx);
    expect(data.asOf).toBe('2026-09-14');
    expect(data.windows).toEqual({
      last30Days: { from: '2026-08-15', to: '2026-09-14' },
      previous30Days: { from: '2026-07-16', to: '2026-08-14' },
    });
    expect(data.spend?.window).toMatchObject({ start: '2026-08-16', end: '2026-09-15' });
    expect(data.spend?.monthly.request).toMatchObject({
      start: '2026-04-01',
      end: '2026-09-15',
      timezone: 'UTC',
    });
    expect(data.usage.byMonth.at(-1)).toEqual({ month: '2026-09', units: 34, monthToDate: true });
  });

  // firstOfMonth sets the month before the day, so on the 29th–31st a short
  // month overflows into the next. Labels asked of it one month at a time used
  // to skip and repeat months and flag an empty future bucket as "this month so
  // far"; they must come from the loader's one start, like the Reports page's.
  describe('at the end of a long month', () => {
    const SHORT = [
      'Jan',
      'Feb',
      'Mar',
      'Apr',
      'May',
      'Jun',
      'Jul',
      'Aug',
      'Sep',
      'Oct',
      'Nov',
      'Dec',
    ];

    it.each([
      {
        today: [7, 31],
        invoices: [
          invoice(7, 10, 400, 'Medline', 'PPE'),
          invoice(6, 20, 100, 'Costco', 'Food'),
          invoice(4, 30, 30, 'Sysco', 'Food'),
        ],
        uses: [used(7, 20, 12, 'Nitrile Gloves')],
        spend: [
          ['2026-03', 0, false],
          ['2026-04', 30, false],
          ['2026-05', 0, false],
          ['2026-06', 100, false],
          ['2026-07', 400, true],
        ],
        units: ['2026-07', 12],
      },
      {
        today: [10, 31],
        invoices: [
          invoice(9, 15, 250, 'Medline', 'PPE'),
          invoice(10, 5, 90, 'Costco', 'Food'),
          invoice(6, 30, 60, 'Sysco', 'Food'),
        ],
        uses: [used(9, 30, 7, 'Nitrile Gloves')],
        spend: [
          ['2026-05', 0, false],
          ['2026-06', 60, false],
          ['2026-07', 0, false],
          ['2026-08', 0, false],
          ['2026-09', 250, false],
          ['2026-10', 90, true],
        ],
        units: ['2026-09', 7],
      },
      {
        today: [12, 31],
        invoices: [
          invoice(11, 30, 300, 'Medline', 'PPE'),
          invoice(12, 2, 45, 'Costco', 'Food'),
          invoice(9, 30, 70, 'Sysco', 'Food'),
        ],
        uses: [used(11, 12, 9, 'Nitrile Gloves')],
        spend: [
          ['2026-07', 0, false],
          ['2026-08', 0, false],
          ['2026-09', 70, false],
          ['2026-10', 0, false],
          ['2026-11', 300, false],
          ['2026-12', 45, true],
        ],
        units: ['2026-11', 9],
      },
    ])('labels every month once on 2026-$today.0-$today.1', async (c) => {
      const [month, day] = c.today as [number, number];
      vi.setSystemTime(new Date(2026, month - 1, day, 15, 0, 0));
      const { data } = await overview(
        ctxFor(
          workspace('pro', {
            invoices: c.invoices,
            spend_events: [],
            inventory_changes: c.uses,
            verified_facts: c.invoices.map((row, i) =>
              spendFactFixture({
                id: '10000000-0000-4000-8000-' + String(i + 1).padStart(12, '0'),
                amountMinor: String(row.total_amount * 100),
                businessDate: row.invoice_date.slice(0, 10),
                effectiveDate: row.invoice_date.slice(0, 10),
              }),
            ),
          }),
        ).ctx,
      );

      expect(
        data.spend?.monthly.buckets
          .filter((bucket) => bucket.dimension === 'month')
          .map((bucket) => [bucket.key, bucket.amountMinor]),
      ).toEqual(
        c.invoices.map((row) => [row.invoice_date.slice(0, 7), String(row.total_amount * 100)]),
      );
      expect(data.spend?.monthly.request.end).toBe(
        new Date(Date.UTC(2026, month - 1, day + 1)).toISOString().slice(0, 10),
      );
      const [unitsMonth, units] = c.units as [string, number];
      expect(data.usage.byMonth.find((m) => m.units > 0)).toMatchObject({
        month: unitsMonth,
        units,
      });

      for (const series of [data.usage.byMonth]) {
        const labels = series.map((m) => m.month);
        expect(new Set(labels).size).toBe(labels.length);
        // Exactly one running month, it is today's, and nothing after it.
        expect(series.filter((m) => m.monthToDate).map((m) => m.month)).toEqual([
          data.asOf.slice(0, 7),
        ]);
        expect(series.at(-1)?.monthToDate).toBe(true);
        // The same month names the Reports page puts under the same buckets.
        expect(labels.map((l) => SHORT[Number(l.slice(5)) - 1])).toEqual(
          monthLabels(firstOfMonth(5)).slice(0, labels.length),
        );
      }
    });
  });

  it('uses verified purchase facts, excludes invoices and one-unit recommendation intent', async () => {
    const { data } = await overview(ctxFor(workspace('pro')).ctx);
    expect(
      data.spend?.current.buckets.find((bucket) => bucket.dimension === 'total'),
    ).toMatchObject({ amountMinor: '50000', currency: 'USD', exponent: 2, factCount: 2 });
    expect(
      data.spend?.previous.buckets.find((bucket) => bucket.dimension === 'total')?.amountMinor,
    ).toBe('25000');
    expect(data.spend?.current.coverage.sourceCoverage).toBe('unknown');
    expect(data.spend?.cash.buckets).toEqual([]);
    expect(data.spend?.commitments.buckets).toEqual([]);
    expect(data.spend?.current).not.toHaveProperty('facts');
  });

  it('answers who the org buys from, with the same swap count savings-summary gives', async () => {
    const { ctx, db } = ctxFor(workspace('pro'));
    const { data } = await overview(ctx);
    expect(data.suppliers?.vendorsLast30Days).toBe(2);
    expect(
      data.suppliers?.spendLast30Days.map((bucket) => [bucket.key, bucket.amountMinor]),
    ).toEqual([
      ['Medline', '40000'],
      ['Costco', '10000'],
    ]);
    const summary = await savingsSummary(db.sb as never, ORG);
    expect(data.suppliers?.cheaperSwapsFound).toBe(summary.recCount);
  });

  it('reports observed history but withholds a trend without verified coverage', async () => {
    const { data } = await overview(ctxFor(workspace('pro')).ctx);
    expect(data.usage).toMatchObject({
      unitsLast30Days: 44,
      unitsPrevious30Days: 8,
      changePct: null,
      comparablePeriods: false,
      coverage: { status: 'unknown', observedUnits: 44, unitsPerDay: null },
      topItems: [
        { name: 'Nitrile Gloves', unitsLast30Days: 40, unitsPrevious30Days: 8 },
        { name: 'Face Masks', unitsLast30Days: 4, unitsPrevious30Days: 0 },
      ],
    });
    expect(Object.keys(data.usage).sort()).toEqual([
      'byMonth',
      'changePct',
      'comparablePeriods',
      'coverage',
      'topItems',
      'unitsLast30Days',
      'unitsPrevious30Days',
    ]);
  });

  // Usage is consumption only (PM-551): a room-to-room move, an undone take and
  // a correction are not stock used, so none of them may reach the figures.
  describe('stock moved between rooms', () => {
    const moved = {
      ...used(9, 10, 40, 'Exam Gowns'),
      source: 'internal_transfer',
      transfer_id: 't-1',
    };

    it('leaves a move, an undone take and a correction out of usage', async () => {
      const undone = used(9, 11, 25, 'Exam Gowns');
      const correction = {
        ...used(9, 12, 6, 'Exam Gowns'),
        source: 'correction',
        undo_of_change_id: 'ch-added',
      };
      const tables = workspace('pro', {
        inventory_changes: [
          ...(workspace('pro').inventory_changes ?? []),
          moved,
          undone,
          correction,
          {
            id: 'ch-undo',
            organization_id: ORG,
            inventory_item_id: itemIdFor('Exam Gowns'),
            source: 'correction',
            transfer_id: null,
            quantity_delta: 25,
            created_at: at(9, 13),
            undo_of_change_id: undone.id,
          },
        ],
      });
      const { data } = await overview(ctxFor(tables).ctx);
      const { data: plain } = await overview(ctxFor(workspace('pro')).ctx);
      expect(data.usage).toEqual(plain.usage);
      expect(data.usage.topItems.map((item) => item.name)).not.toContain('Exam Gowns');
    });

    it('never hands the model a sentence calling a move "used"', async () => {
      const tables = workspace('pro', {
        inventory_changes: [...(workspace('pro').inventory_changes ?? []), moved],
      });
      const { data } = await overview(ctxFor(tables).ctx);
      expect(data.usage).not.toHaveProperty('takeaway');
      const json = JSON.stringify(data);
      expect(json).not.toMatch(/\bus(ed|ing)\b/i);
      // Numeric subtype keys are evidence, not a sentence describing a move as use.
      expect(json).not.toMatch(/consum(ed|ing|ption of)/i);
      expect(data.usage.coverage?.subtypes.internal_consumption).toBe(0);
    });

    it('tells the model usage leaves out moves, undone changes and corrections', () => {
      const d = reportsOverviewRead.tool.description;
      expect(d).toMatch(/not a move between rooms, not undone and not a correction/);
      expect(d).not.toMatch(/recorded decreases/);
      expect(d).not.toMatch(/MOVED from one room to another/);
    });
  });

  it('caps only the usage display list; all supplier and category buckets remain present', async () => {
    const items = Array.from({ length: 25 }, (_, i) => used(9, 10, 30 - i, 'Item ' + i));
    const facts = Array.from({ length: 9 }, (_, i) =>
      spendFactFixture({
        id: '10000000-0000-4000-8000-' + String(i + 1).padStart(12, '0'),
        supplier: 'Vendor ' + i,
        category: 'Category ' + i,
      }),
    );
    const { data } = await overview(
      ctxFor(workspace('pro', { inventory_changes: items, verified_facts: facts })).ctx,
    );
    expect(data.usage.topItems).toHaveLength(20);
    expect(
      data.spend?.current.buckets.filter((bucket) => bucket.dimension === 'category'),
    ).toHaveLength(9);
    expect(data.suppliers?.spendLast30Days).toHaveLength(9);
    expect(reportsOverviewRead.tool.description).toContain('topItems is the top 20 items');
    expect(reportsOverviewRead.tool.description).toContain('same scoped service');
  });

  // One question, one number: savings-realized is the Savings report's figure.
  // A second copy here would let the model quote two savings answers.
  it('carries no savings figure of its own and sends savings questions to savings-realized', async () => {
    const { data } = await overview(ctxFor(workspace('pro')).ctx);
    expect(Object.keys(data)).not.toContain('savings');
    expect(reportsOverviewRead.tool.description).toContain('savings-realized');
    // …and it never turns a Starter reader's savings question into a Pro figure.
    expect(reportsOverviewRead.tool.description).toMatch(
      /savings-realized, part of the Pro Savings report — when notIncluded is set, relay it for a savings question/,
    );
  });

  it('counts the rows the model got', async () => {
    const { resultCount } = await overview(ctxFor(workspace('pro')).ctx);
    // 2 usage items + 2 spend categories + 2 supplier shares.
    expect(resultCount).toBe(6);
  });

  describe('outside Pro', () => {
    // GET /api/mobile/reports and the Reports pages: usage is on every plan,
    // spend and suppliers are Pro — and nothing of them reaches a Starter reader.
    it('answers usage only, with no spend or supplier figure anywhere in the data', async () => {
      const { data, resultCount } = await overview(ctxFor(workspace('starter')).ctx);
      expect(data.usage.unitsLast30Days).toBe(44);
      expect(data.spend).toBeNull();
      expect(data.suppliers).toBeNull();
      const json = JSON.stringify(data);
      for (const leak of ['518.5', '418.5', 'Medline', 'Costco', 'Food']) {
        expect(json).not.toContain(leak);
      }
      expect(resultCount).toBe(2);
    });

    it('tells a manager where to upgrade and staff who can', async () => {
      const manager = (await overview(ctxFor(workspace('starter'), 'manager').ctx)).data;
      expect(manager.notIncluded).toMatch(/included with Pro/);
      // The phone's Starter summary names savings too: the Savings report is Pro.
      expect(manager.notIncluded).toMatch(/savings/);
      expect(manager.notIncluded).toMatch(/Settings → Billing/);

      const staff = (await overview(ctxFor(workspace('starter'), 'staff').ctx)).data;
      expect(staff.notIncluded).toMatch(/included with Pro/);
      expect(staff.notIncluded).toMatch(/owner or manager/);
      expect(staff.notIncluded).not.toMatch(/Settings → Billing/);
    });

    it('says nothing is withheld on Pro', async () => {
      const { data } = await overview(ctxFor(workspace('pro')).ctx);
      expect(data.notIncluded).toBeNull();
    });
  });

  it('reads the plan of the caller’s own workspace', async () => {
    const { ctx, db } = ctxFor(workspace('pro'));
    await overview(ctx);
    expect(db.reads.find((r) => r.table === 'organizations')?.eq).toEqual([['id', ORG]]);
  });

  // A failed read must never become a confident zero ("you spent nothing").
  it.each(['spend_events', 'inventory_changes'])(
    'fails rather than reporting zeros when %s cannot be read',
    async (table) => {
      await expect(overview(ctxFor(workspace('pro'), 'manager', table).ctx)).rejects.toThrow(
        table === 'spend_events' ? 'Spend could not be loaded' : 'inventory_changes unavailable',
      );
    },
  );

  // Errors never grant a paid feature: no plan, no spend.
  it('fails when the plan cannot be read', async () => {
    await expect(
      overview(ctxFor(workspace('pro'), 'manager', 'organizations').ctx),
    ).rejects.toThrow(/plan/i);
  });

  it('does not include or silently cap legacy invoices in canonical spend', async () => {
    const many = Array.from({ length: 2001 }, () => invoice(9, 1, 0, 'Medline', 'PPE'));
    const { data } = await overview(ctxFor(workspace('pro', { invoices: many })).ctx);
    expect(data.incomplete).toBe(false);
    expect(data.spend?.current.coverage.factCount).toBe(2);
    const { data: whole } = await overview(ctxFor(workspace('pro')).ctx);
    expect(whole.incomplete).toBe(false);
  });
});
