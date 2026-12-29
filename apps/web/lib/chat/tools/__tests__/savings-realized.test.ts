import { describe, expect, it } from 'vitest';
import { TOOLS } from '../index';
import { savingsRealized } from '../reads';
import { reportsOverviewRead } from '@/lib/chat/actions/reports';

const ORG = '0a0a0a0a-0000-4000-8000-000000000001';
const ITEM = '22222222-2222-4222-8222-222222222222';

type Row = Record<string, unknown>;

/**
 * The three tables the realized-savings loader reads, with the filters it
 * applies honoured — so the shape asserted below is what the tool really hands
 * the model, not a shape a mock was told to return.
 */
function fakeDb(tables: Record<string, Row[]>) {
  const from = (table: string) => {
    let rows = [...(tables[table] ?? [])];
    const query = {
      select: () => query,
      eq: (c: string, v: unknown) => ((rows = rows.filter((r) => r[c] === v)), query),
      gt: (c: string, v: number) => ((rows = rows.filter((r) => (r[c] as number) > v)), query),
      gte: (c: string, v: string) => ((rows = rows.filter((r) => (r[c] as string) >= v)), query),
      in: (c: string, v: unknown[]) => ((rows = rows.filter((r) => v.includes(r[c]))), query),
      order: () => query,
      limit: (n: number) => ((rows = rows.slice(0, n)), query),
      then: (resolve: (value: { data: Row[]; error: null }) => unknown) =>
        resolve({ data: rows, error: null }),
    };
    return query;
  };
  return { from } as never;
}

const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();

describe('savings-realized', () => {
  const tool = TOOLS.find((t) => t.name === 'savings-realized')!;

  // One delivery bought at an invoice price below the previous invoice price:
  // (5.00 − 4.00) × 10 = $10 saved, the one kind of saving the loader counts.
  const db = fakeDb({
    inventory_changes: [
      {
        organization_id: ORG,
        inventory_item_id: ITEM,
        source: 'vendor_delivery',
        quantity_delta: 10,
        created_at: daysAgo(3),
        inventory_items: { display_name: 'Nitrile Gloves' },
      },
    ],
    vendor_prices: [
      {
        organization_id: ORG,
        inventory_item_id: ITEM,
        source: 'invoice',
        unit_price: 5,
        quoted_at: daysAgo(40),
      },
      {
        organization_id: ORG,
        inventory_item_id: ITEM,
        source: 'invoice',
        unit_price: 4,
        quoted_at: daysAgo(10),
      },
    ],
    inventory_items: [{ organization_id: ORG, id: ITEM, unit_cost: null }],
  });

  it('describes every field the loader returns', async () => {
    const data = await savingsRealized(db, ORG);
    expect(data.total).toBe(10);
    for (const field of Object.keys(data)) expect(tool.description).toContain(field);
  });

  // What the loader actually measures (lib/reports/realized-savings.ts): money
  // already saved on deliveries, from invoice price drops, over 12 months, per
  // calendar month. The old description said the opposite on each count.
  it('says what the number is — realized on deliveries, not locked in by accepting recs', () => {
    const d = tool.description;
    expect(d).toMatch(/last 12 months/);
    expect(d).toMatch(/invoice price/);
    expect(d).toMatch(/deliver/);
    expect(d).not.toMatch(/locked in/i);
    expect(d).not.toMatch(/how many were accepted/i);
    expect(d).not.toMatch(/projected annual/i);
    expect(d).toMatch(/not cumulative/);
  });

  // Fixing the one description is not enough while another still hands the
  // model the old meaning: two definitions of one number, and it picks either.
  // Every model-facing description that names savings-realized must agree —
  // the reports read included, which routes savings questions to it.
  it('is never redefined as locked-in or projected savings by any other tool', () => {
    const mentions = [...TOOLS, reportsOverviewRead.tool].filter(
      (t) => t.name !== 'savings-realized' && t.description.includes('savings-realized'),
    );
    expect(mentions.map((t) => t.name)).toEqual(
      expect.arrayContaining(['savings-trend', 'reports-overview']),
    );
    for (const t of mentions) {
      expect(t.description, t.name).not.toMatch(/locked[ -]in/i);
      expect(t.description, t.name).not.toMatch(/projected annual/i);
      expect(t.description, t.name).not.toMatch(/by accepting rec/i);
    }
  });
});
