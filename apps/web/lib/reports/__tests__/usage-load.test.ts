import { describe, expect, it } from 'vitest';
import {
  changeRow,
  consumptionTable,
  fakeSupabase,
  mixedDecreases,
} from '@/tests/helpers/fake-supabase';
import { loadUsageEvents } from '../usage-load';

const SINCE = '2026-01-01T00:00:00.000Z';
const AT = '2026-10-20T12:00:00.000Z';

const gloves = {
  id: 'i1',
  organization_id: 'org-1',
  display_name: 'Gloves',
  category: 'PPE',
  unit_cost: 3,
};

describe('loadUsageEvents', () => {
  it('returns only real consumption, labelled with its item', async () => {
    const { sb } = fakeSupabase({
      pos_consumption_evidence_v1: [],
      inventory_changes: mixedDecreases('i1', AT).table,
      inventory_items: [gloves],
    });

    const until = '2026-10-25T12:00:00.000Z';
    const events = await loadUsageEvents(sb, 'org-1', SINCE, until);

    expect(events).toEqual([
      {
        itemId: 'i1',
        units: 2,
        createdAt: new Date(AT),
        name: 'Gloves',
        category: 'PPE',
        unitCost: 3,
        usage: {
          seriesKey: 'i1',
          precision: 'recorded_local',
          subtype: 'unknown',
          coverage: null,
          window: { start: SINCE, end: until },
        },
      },
    ]);
  });

  it("labels a removed item's past use, scoped to the org", async () => {
    const { sb, queries } = fakeSupabase({
      pos_consumption_evidence_v1: [],
      inventory_changes: consumptionTable([changeRow('c1', 'i1', -1, { created_at: AT })]),
      inventory_items: [{ ...gloves, removed_at: '2026-10-21T00:00:00.000Z' }],
    });

    const [event] = await loadUsageEvents(sb, 'org-1', SINCE);

    expect(event?.name).toBe('Gloves');
    const labels = queries.filter((q) => q.table === 'inventory_items');
    expect(labels[0]?.calls).toContainEqual(['eq', 'organization_id', 'org-1']);
    expect(labels.flatMap((q) => q.calls).some(([, column]) => column === 'removed_at')).toBe(
      false,
    );
  });

  it('reads labels 100 ids at a time and leaves an unlabelled item nameless', async () => {
    const changes = Array.from({ length: 150 }, (_, n) =>
      changeRow(`c${String(n).padStart(3, '0')}`, `i${String(n).padStart(3, '0')}`, -1, {
        created_at: AT,
      }),
    );
    const { sb, queries } = fakeSupabase({
      pos_consumption_evidence_v1: [],
      inventory_changes: consumptionTable(changes),
      inventory_items: [],
    });

    const events = await loadUsageEvents(sb, 'org-1', SINCE);

    expect(events).toHaveLength(150);
    expect(events[0]).toMatchObject({ name: null, category: null, unitCost: null });
    const sizes = queries
      .filter((q) => q.table === 'inventory_items')
      .map((q) => (q.calls.find(([method]) => method === 'in')?.[2] as unknown[]).length);
    expect(sizes).toEqual([100, 50]);
  });

  it('makes no label read when nothing was used', async () => {
    const { sb, queries } = fakeSupabase({
      pos_consumption_evidence_v1: [],
      inventory_changes: consumptionTable([]),
    });

    await expect(loadUsageEvents(sb, 'org-1', SINCE)).resolves.toEqual([]);
    expect(queries.some((q) => q.table === 'inventory_items')).toBe(false);
  });

  it('rethrows a failed label read', async () => {
    const { sb } = fakeSupabase(
      { pos_consumption_evidence_v1: [], inventory_changes: mixedDecreases('i1', AT).table },
      { failTable: 'inventory_items' },
    );

    await expect(loadUsageEvents(sb, 'org-1', SINCE)).rejects.toThrow(
      'inventory_items unavailable',
    );
  });
});
