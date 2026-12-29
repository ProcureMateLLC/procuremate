import { describe, it, expect } from 'vitest';
import { loadRequestCatalog, loadUsuals, scopeSources, toUsualHistory } from '../compose-load';
import { buildUsuals } from '../usuals';

/** A Supabase stand-in that records which tables were queried and resolves a per-table
 *  { data, error } when the chain is awaited. */
function fakeSb(byTable: Record<string, { data: unknown; error: unknown }>) {
  const touched: string[] = [];
  const from = (table: string) => {
    touched.push(table);
    const b: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'order', 'limit', 'in', 'is']) b[m] = () => b;
    (b as { then: (r: (v: unknown) => void) => void }).then = (r) =>
      r(byTable[table] ?? { data: [], error: null });
    return b;
  };
  return { sb: { from } as never, touched };
}

const loc = (id: string, name: string) => ({ id, name });

describe('scopeSources', () => {
  const locations = [
    loc('hub', 'Central Supply'),
    loc('willow', 'Willow House'),
    loc('cedar', 'Cedar House'),
  ];

  it('drops the hub — it fulfils requests, it never makes them', () => {
    const { sources } = scopeSources(locations, { homeLocationId: null, hubLocationId: 'hub' });
    expect(sources.map((s) => s.id)).toEqual(['willow', 'cedar']);
  });

  it('narrows to the home building when the user has one, and starts there', () => {
    const { sources, defaultSourceId } = scopeSources(locations, {
      homeLocationId: 'willow',
      hubLocationId: 'hub',
    });
    expect(sources).toEqual([{ id: 'willow', name: 'Willow House' }]);
    expect(defaultSourceId).toBe('willow');
  });

  it('offers every satellite and starts on the first when there is no home building', () => {
    const { sources, defaultSourceId } = scopeSources(locations, {
      homeLocationId: null,
      hubLocationId: 'hub',
    });
    expect(sources.map((s) => s.id)).toEqual(['willow', 'cedar']);
    expect(defaultSourceId).toBe('willow');
  });

  it('leaves nothing to ask for when the only building is the hub', () => {
    const { sources, defaultSourceId } = scopeSources([loc('hub', 'Central Supply')], {
      homeLocationId: null,
      hubLocationId: 'hub',
    });
    expect(sources).toEqual([]);
    expect(defaultSourceId).toBeUndefined();
  });
});

describe('toUsualHistory + buildUsuals — a building remembers what it asks for', () => {
  const at = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000).toISOString();

  it('aggregates the building rooms inbound moves into a per-product habit', () => {
    const rows = [
      {
        canonical_item_id: 'gloves',
        display_name: 'Nitrile gloves (M)',
        quantity: 12,
        created_at: at(2),
      },
      {
        canonical_item_id: 'gloves',
        display_name: 'Nitrile gloves (M)',
        quantity: 12,
        created_at: at(9),
      },
      {
        canonical_item_id: 'gloves',
        display_name: 'Nitrile gloves (M)',
        quantity: 6,
        created_at: at(20),
      },
    ];
    const usuals = buildUsuals(toUsualHistory(rows), 'building');
    expect(usuals).toHaveLength(1);
    expect(usuals[0]).toMatchObject({
      productKey: 'gloves',
      productName: 'Nitrile gloves (M)',
      // 12 recurs — the mode, not the mean of (12,12,6)=10.
      suggested: { quantity: 12, basis: 'usual' },
    });
  });

  it('drops name-only products — a usual we could not actually request is a dead-end chip', () => {
    const rows = [
      { canonical_item_id: null, display_name: 'Mystery item', quantity: 4, created_at: at(1) },
      { canonical_item_id: 'soap', display_name: 'Hand soap', quantity: 3, created_at: at(1) },
    ];
    const history = toUsualHistory(rows);
    expect(history.map((h) => h.productKey)).toEqual(['soap']);
    expect(buildUsuals(history, 'building').map((u) => u.productKey)).toEqual(['soap']);
  });
});

describe('loadUsuals (IO scoping guard)', () => {
  it('short-circuits to [] when the home building has no rooms — never falls through to org-wide transfers', async () => {
    // The bug this guards: without the early return, an empty roomIds skips the
    // `.in('to_room_id', …)` filter and reads EVERY org transfer, inventing wrong usuals.
    const { sb, touched } = fakeSb({ rooms: { data: [], error: null } });
    const out = await loadUsuals(sb, 'org-1', 'home-with-no-rooms');
    expect(out).toEqual([]);
    expect(touched).toContain('rooms');
    expect(touched).not.toContain('transfers');
  });
});

describe('loadRequestCatalog', () => {
  it('returns distinct requestable products beyond the usuals', async () => {
    const { sb } = fakeSb({
      inventory_items: {
        data: [
          { canonical_item_id: 'soap', display_name: 'Hand Soap' },
          { canonical_item_id: 'gloves', display_name: 'Nitrile Gloves' },
          { canonical_item_id: 'soap', display_name: 'Soap refill duplicate' },
          { canonical_item_id: null, display_name: 'Mystery item' },
        ],
        error: null,
      },
    });

    const catalog = await loadRequestCatalog(sb, 'org-1');

    expect(catalog).toEqual([
      { productKey: 'soap', productName: 'Hand Soap', suggested: null },
      { productKey: 'gloves', productName: 'Nitrile Gloves', suggested: null },
    ]);
  });
});
