import { describe, expect, it } from 'vitest';
import {
  changeRow,
  consumptionTable,
  fakeSupabase,
  mixedDecreases,
} from '@/tests/helpers/fake-supabase';
import { loadCategoryUsage } from '../category-usage-load';

const AT = '2026-10-20T12:00:00.000Z';

const items = [
  { id: 'i1', organization_id: 'org-1', category: 'PPE' },
  { id: 'i2', organization_id: 'org-1', category: 'PPE' },
  { id: 'i3', organization_id: 'org-1', category: 'Cleaning' },
];

describe('loadCategoryUsage', () => {
  it("returns only real consumption across the category's live items, oldest first", async () => {
    const { changes, undos } = mixedDecreases('i1', AT);
    const { sb, queries } = fakeSupabase({
      pos_consumption_evidence_v1: [],
      inventory_items: items,
      inventory_changes: consumptionTable(
        [
          ...changes,
          changeRow('d1', 'i2', -3, { created_at: '2026-10-01T09:00:00.000Z' }),
          changeRow('d2', 'i3', -9, { created_at: AT }),
        ],
        undos,
      ),
    });

    const rows = await loadCategoryUsage(sb, 'org-1', 'PPE');

    expect(rows).toEqual([
      { inventory_item_id: 'i2', quantity_delta: -3, created_at: '2026-10-01T09:00:00.000Z' },
      { inventory_item_id: 'i1', quantity_delta: -2, created_at: AT },
    ]);
    const [itemRead] = queries.filter((q) => q.table === 'inventory_items');
    expect(itemRead?.calls).toEqual(
      expect.arrayContaining([
        ['eq', 'organization_id', 'org-1'],
        ['eq', 'category', 'PPE'],
        ['is', 'removed_at', null],
      ]),
    );
  });

  it('reads nothing for an item with no category', async () => {
    const { sb, queries } = fakeSupabase({ pos_consumption_evidence_v1: [] });

    await expect(loadCategoryUsage(sb, 'org-1', null)).resolves.toEqual([]);
    expect(queries).toHaveLength(0);
  });

  it('rethrows a failed read', async () => {
    const { sb } = fakeSupabase(
      { pos_consumption_evidence_v1: [], inventory_items: items },
      { failTable: 'inventory_changes' },
    );

    await expect(loadCategoryUsage(sb, 'org-1', 'PPE')).rejects.toThrow(
      'inventory_changes unavailable',
    );
  });
});
