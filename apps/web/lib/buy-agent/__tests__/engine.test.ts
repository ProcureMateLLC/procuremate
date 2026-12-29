vi.mock('@/lib/buy/product-image-load', () => ({
  resolveProductImage: vi.fn().mockResolvedValue(null),
}));
import { describe, it, expect, vi } from 'vitest';
import {
  researchSavingsForItems,
  runUrgencySweep,
  runResearchSweep,
  selectEligibleItems,
} from '../engine';
import type { ItemToResearch, ResearchedOffer } from '../compute';
import type { UrgencyResult } from '../urgency';
import type { ResearchFn } from '../research';
import { ResearchRateLimitedError } from '../pipeline';
import { UpstreamQuotaError } from '@/lib/api/upstream-quota';
import { matchesTestOr } from '@/tests/helpers/fake-supabase';

vi.mock('@/lib/ai-credit/gate', () => ({ hasAiCredit: vi.fn().mockResolvedValue(true) }));

function item(id: string, overrides: Partial<ItemToResearch> = {}): ItemToResearch {
  return {
    id,
    canonicalItemId: 'c-' + id,
    displayName: 'Item ' + id,
    category: null,
    identifiers: [],
    currentUnitPrice: 10,
    quantityOnHand: 3,
    ...overrides,
  };
}

function offer(): ResearchedOffer {
  return {
    vendorName: 'CheapCo',
    unitPrice: 7,
    packSize: 1,
    shipping: 0,
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = () => done();
  });
  return { promise, resolve };
}

describe('researchSavingsForItems', () => {
  it('stops billable research when credit runs out between items', async () => {
    const rpc = vi.fn().mockResolvedValue({ error: null });
    const research = vi.fn().mockResolvedValue(offer());
    const credit = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
    const result = await researchSavingsForItems(
      { rpc } as never,
      'org-1',
      [item('a'), item('b')],
      research,
      credit,
    );
    expect(research).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(result.researched).toBe(1);
    expect(result.skipped).toHaveLength(1);
  });

  it('writes a rec via engine_upsert_savings_rec for each defensible saving', async () => {
    const rpc = vi.fn().mockResolvedValue({ error: null });
    const sb = { rpc } as never;
    const research = vi.fn((it: ItemToResearch): Promise<ResearchedOffer> =>
      Promise.resolve({
        vendorName: 'CheapCo',
        unitPrice: 7,
        packSize: 1,
        shipping: 0,
        notes: it.id,
      }),
    );

    const result = await researchSavingsForItems(sb, 'org-1', [item('a'), item('b')], research);

    expect(result.researched).toBe(2);
    expect(result.created).toBe(2);
    expect(result.skipped).toHaveLength(0);
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(rpc).toHaveBeenCalledWith(
      'engine_upsert_savings_rec',
      expect.objectContaining({ p_org: 'org-1', p_vendor_name: 'CheapCo' }),
    );
  });

  it('passes p_canonical_item as null (not "") for items without a canonical link', async () => {
    const rpc = vi.fn().mockResolvedValue({ error: null });
    const sb = { rpc } as never;
    const research = vi.fn((): Promise<ResearchedOffer> =>
      Promise.resolve({ vendorName: 'CheapCo', unitPrice: 7, packSize: 1, shipping: 0 }),
    );

    await researchSavingsForItems(sb, 'org-1', [item('a', { canonicalItemId: null })], research);

    // Regression: coercing null -> '' crashed the uuid bind in engine_upsert_savings_rec
    // and dropped recs for every non-canonical item (invoice/manually-added inventory).
    expect(rpc).toHaveBeenCalledWith(
      'engine_upsert_savings_rec',
      expect.objectContaining({ p_canonical_item: null }),
    );
  });

  it('records a skip (no write) when there is no saving', async () => {
    const rpc = vi.fn().mockResolvedValue({ error: null });
    const sb = { rpc } as never;
    const research = vi.fn((): Promise<ResearchedOffer> =>
      Promise.resolve({ vendorName: 'Pricey', unitPrice: 20 }),
    );

    const result = await researchSavingsForItems(sb, 'org-1', [item('a')], research);

    expect(result.created).toBe(0);
    expect(result.skipped).toHaveLength(1);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('captures a per-item research error instead of aborting the run', async () => {
    const rpc = vi.fn().mockResolvedValue({ error: null });
    const sb = { rpc } as never;
    const research = vi
      .fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({ vendorName: 'CheapCo', unitPrice: 7, packSize: 1, shipping: 0 });

    const result = await researchSavingsForItems(sb, 'org-1', [item('a'), item('b')], research);

    expect(result.researched).toBe(2);
    expect(result.created).toBe(1);
    expect(result.skipped).toEqual([{ item: 'Item a', reason: 'boom' }]);
  });

  it('stops remaining item research when upstream quota is exhausted', async () => {
    const rpc = vi.fn().mockResolvedValue({ error: null });
    const sb = { rpc } as never;
    const items = [item('a'), item('b'), item('c')];
    const research = vi
      .fn()
      .mockResolvedValueOnce(offer())
      .mockRejectedValueOnce(new UpstreamQuotaError())
      .mockResolvedValueOnce(offer());

    await expect(researchSavingsForItems(sb, 'org-1', items, research)).rejects.toBeInstanceOf(
      UpstreamQuotaError,
    );
    expect(research).toHaveBeenCalledTimes(2);
  });

  it('records a skip when the RPC write fails', async () => {
    const rpc = vi.fn().mockResolvedValue({ error: { message: 'db down' } });
    const sb = { rpc } as never;
    const research = vi.fn((): Promise<ResearchedOffer> =>
      Promise.resolve({ vendorName: 'CheapCo', unitPrice: 7, packSize: 1, shipping: 0 }),
    );

    const result = await researchSavingsForItems(sb, 'org-1', [item('a')], research);

    expect(result.created).toBe(0);
    expect(result.skipped[0]?.reason).toContain('write failed');
  });
});

// Helper: build a minimal Supabase mock that satisfies the urgency sweep queries.
function makeUrgencySb({
  items = [] as {
    id: string;
    quantity_on_hand: number;
    category: string | null;
    primary_vendor: string | null;
    urgency_frozen: boolean;
    reorder_point: number | null;
  }[],
  changes = [] as {
    id?: string;
    inventory_item_id: string;
    quantity_delta: number;
    created_at: string;
    source?: string | null;
    transfer_id?: string | null;
  }[],
  undoRows = [] as { id: string; undo_of_change_id: string }[],
  /** Fails the usage read (the stock decreases). */
  changesError = null as { message: string } | null,
  vendors = [] as { name: string; default_lead_days: number }[],
  activeRecs = [] as { inventory_item_id: string }[],
  verifiedCoverage = false,
} = {}) {
  const rpc = vi.fn().mockResolvedValue({ error: null });
  const changeRows = changes.map((c, n) => ({
    id: `ch-${n}`,
    source: 'manual',
    transfer_id: null,
    ...c,
  }));
  const from = vi.fn((table: string) => {
    let columns = '';
    let sourceFilter = '';
    const returnData = (): unknown => {
      if (table === 'inventory_items') return items;
      if (table === 'inventory_changes') {
        // The shared consumption loader reads the decreases, then the undone ids.
        return columns === 'id, undo_of_change_id'
          ? undoRows
          : changeRows
              .filter((row) => !sourceFilter || matchesTestOr(row, sourceFilter))
              .map((row) => ({
                ...row,
                consumption_context: verifiedCoverage
                  ? {
                      version: 'consumption-coverage-v1',
                      sourceKey: 'test',
                      evidenceId: 'coverage-test',
                      ownAnalytics: true,
                      verifiedFrom: new Date(Date.now() - 61 * 86_400_000).toISOString(),
                      verifiedThrough: new Date().toISOString(),
                      interruptions: [],
                    }
                  : null,
              }));
      }
      if (table === 'vendors') return vendors;
      if (table === 'recommendations') return activeRecs;
      if (table === 'reorder_threshold_proposals') return [];
      return null;
    };

    const failure = (): { message: string } | null =>
      table === 'inventory_changes' && columns !== 'id, undo_of_change_id' ? changesError : null;
    const chain: Record<string, unknown> = {
      or: (expression: string) => {
        sourceFilter = expression;
        return chain;
      },
      select: vi.fn((c: string) => {
        columns = c;
        return chain;
      }),
      then: (onResolve: (val: unknown) => void) => {
        const error = failure();
        return Promise.resolve(
          error ? { data: null, error } : { data: returnData(), error: null },
        ).then(onResolve);
      },
    };
    for (const m of ['eq', 'filter', 'is', 'lt', 'gte', 'in', 'not', 'order', 'limit', 'gt']) {
      chain[m] = vi.fn(() => chain);
    }
    return chain;
  });
  return { sb: { from, rpc } as never, rpc };
}

describe('runUrgencySweep', () => {
  it('returns empty result when org has no items', async () => {
    const { sb } = makeUrgencySb({ items: [] });
    const result = await runUrgencySweep(sb, 'org-1');
    expect(result.updated).toBe(0);
    expect(result.byItem.size).toBe(0);
  });

  it('calls engine_update_rec_urgency for items that have an active rec', async () => {
    const { sb, rpc } = makeUrgencySb({
      items: [
        {
          id: 'i1',
          quantity_on_hand: 5,
          category: null,
          primary_vendor: null,
          urgency_frozen: false,
          reorder_point: null,
        },
      ],
      changes: [
        { inventory_item_id: 'i1', quantity_delta: -2, created_at: new Date().toISOString() },
        { inventory_item_id: 'i1', quantity_delta: -2, created_at: new Date().toISOString() },
        { inventory_item_id: 'i1', quantity_delta: -2, created_at: new Date().toISOString() },
      ],
      activeRecs: [{ inventory_item_id: 'i1' }],
    });
    await runUrgencySweep(sb, 'org-1');
    expect(rpc).toHaveBeenCalledWith(
      'engine_update_rec_urgency',
      expect.objectContaining({ p_inventory_item: 'i1' }),
    );
  });

  it('returns a byItem map with urgency results', async () => {
    const { sb } = makeUrgencySb({
      items: [
        {
          id: 'i1',
          quantity_on_hand: 100,
          category: null,
          primary_vendor: null,
          urgency_frozen: false,
          reorder_point: null,
        },
      ],
      changes: [], // no history → low urgency
    });
    const result = await runUrgencySweep(sb, 'org-1');
    expect(result.byItem.has('i1')).toBe(true);
    const urgencyData: UrgencyResult = result.byItem.get('i1')!;
    expect(urgencyData.urgency).toBe('low');
  });

  it('proposes a reorder threshold for items with burn rate and no reorder_point', async () => {
    const { sb, rpc } = makeUrgencySb({
      verifiedCoverage: true,
      items: [
        {
          id: 'i1',
          quantity_on_hand: 5,
          category: null,
          primary_vendor: null,
          urgency_frozen: false,
          reorder_point: null,
        },
      ],
      changes: [
        ...[1, 2, 3].map((days) => ({
          inventory_item_id: 'i1',
          quantity_delta: -3,
          created_at: new Date(Date.now() - days * 86_400_000).toISOString(),
        })),
      ],
    });
    const result = await runUrgencySweep(sb, 'org-1');
    expect(result.thresholdProposals).toBe(1);
    expect(rpc).toHaveBeenCalledWith(
      'propose_reorder_threshold',
      expect.objectContaining({ p_item: 'i1' }),
    );
  });

  it('counts only real usage: no moves, corrections, or undone takes (PM-539)', async () => {
    const at = new Date().toISOString();
    const { sb, rpc } = makeUrgencySb({
      items: [
        {
          id: 'i1',
          quantity_on_hand: 5,
          category: null,
          primary_vendor: null,
          urgency_frozen: false,
          reorder_point: null,
        },
      ],
      changes: [
        { inventory_item_id: 'i1', quantity_delta: -10, created_at: at, transfer_id: 't1' },
        { inventory_item_id: 'i1', quantity_delta: -5, created_at: at, source: 'correction' },
        { id: 'undone', inventory_item_id: 'i1', quantity_delta: -3, created_at: at },
        { inventory_item_id: 'i1', quantity_delta: -2, created_at: at },
        { inventory_item_id: 'i1', quantity_delta: -2, created_at: at },
      ],
      undoRows: [{ id: 'fix', undo_of_change_id: 'undone' }],
      activeRecs: [{ inventory_item_id: 'i1' }],
    });

    const result = await runUrgencySweep(sb, 'org-1');

    // Two real uses are too few for a burn rate, so no threshold is proposed
    // and the item is not urgent.
    expect(result.byItem.get('i1')?.unitsPerDay).toBeNull();
    expect(result.byItem.get('i1')?.urgency).toBe('low');
    expect(result.thresholdProposals).toBe(0);
    expect(rpc).not.toHaveBeenCalledWith('propose_reorder_threshold', expect.anything());
    expect(rpc).toHaveBeenCalledWith(
      'engine_update_rec_urgency',
      expect.objectContaining({ p_inventory_item: 'i1', p_urgency: 'low' }),
    );
  });

  // The old read ignored its error and swept as if nothing had been used, which
  // wrote every active rec down to "low". A failed read now fails this org's
  // sweep and writes nothing; each caller isolates one org's failure (the
  // urgency cron, runPerOrgAiSweep) or answers only that org's request.
  it('fails without writing when the usage read fails', async () => {
    const { sb, rpc } = makeUrgencySb({
      items: [
        {
          id: 'i1',
          quantity_on_hand: 5,
          category: null,
          primary_vendor: null,
          urgency_frozen: false,
          reorder_point: null,
        },
      ],
      changesError: { message: 'statement timeout' },
      activeRecs: [{ inventory_item_id: 'i1' }],
    });

    await expect(runUrgencySweep(sb, 'org-1')).rejects.toThrow('statement timeout');
    expect(rpc).not.toHaveBeenCalled();
  });
});

function rawItem(id: string) {
  return {
    id,
    quantity_on_hand: 3,
    category: null,
    primary_vendor: null,
    urgency_frozen: false,
    reorder_point: null,
    canonical_item_id: null,
    display_name: `Item ${id}`,
  };
}

function makeSbForSelect({
  items = [] as {
    id: string;
    quantity_on_hand: number;
    category: string | null;
    primary_vendor: string | null;
    urgency_frozen: boolean;
    reorder_point: number | null;
    canonical_item_id: string | null;
    display_name: string;
  }[],
  activeRecs = [] as { inventory_item_id: string; is_stale: boolean }[],
  dismissedRecs = [] as { inventory_item_id: string; dismissed_at: string }[],
  prices = [] as { inventory_item_id: string; unit_price: number }[],
  identifiers = [] as never[],
  orgSettings = [] as { key: string; value: unknown }[],
} = {}) {
  const rpc = vi.fn().mockResolvedValue({ error: null });
  const from = vi.fn((table: string) => {
    if (table === 'org_settings') {
      const val = orgSettings.find((s) => s.key === 'recommendation.dismissed_return_days');
      const chain = {
        select: vi.fn(() => chain),
        eq: vi.fn(() => chain),
        is: vi.fn(() => chain),
        in: vi.fn(() => chain),
        not: vi.fn(() => chain),
        order: vi.fn(() => chain),
        maybeSingle: vi.fn(() => Promise.resolve({ data: val ?? null })),
        then: (onResolve: (val: unknown) => void) =>
          Promise.resolve({ data: val ?? null }).then(onResolve),
      };
      return chain as never;
    }

    let status: string | null = null;
    const createChainable = (data: unknown): never => {
      return {
        select: vi.fn(() => createChainable(data)),
        eq: vi.fn((col: string, val: unknown) => {
          if (col === 'status') status = val as string;
          return createChainable(data);
        }),
        is: vi.fn(() => createChainable(data)),
        in: vi.fn(() => createChainable(data)),
        not: vi.fn(() => createChainable(data)),
        order: vi.fn(() => createChainable(data)),
        maybeSingle: vi.fn(() => Promise.resolve({ data: data ?? null })),
        then: (onResolve: (val: unknown) => void) => {
          let resultData = data;
          if (table === 'recommendations') {
            resultData = status === 'active' ? activeRecs : dismissedRecs;
          }
          return Promise.resolve({ data: resultData, error: null }).then(onResolve);
        },
      } as never;
    };

    if (table === 'inventory_items') return createChainable(items);
    if (table === 'recommendations') return createChainable(null);
    if (table === 'vendor_prices') return createChainable(prices);
    if (table === 'item_identifiers') return createChainable(identifiers);
    return createChainable(null);
  });
  return { from, rpc } as never;
}

describe('selectEligibleItems — lifecycle', () => {
  it('re-includes an item whose active rec is stale', async () => {
    const activeRecs = [{ inventory_item_id: 'i1', is_stale: true }];
    const sb = makeSbForSelect({ activeRecs, dismissedRecs: [], items: [rawItem('i1')] });
    const result = await selectEligibleItems(sb, 'org-1');
    expect(result.some((it) => it.id === 'i1')).toBe(true);
  });

  it('excludes an item whose active rec is not stale', async () => {
    const activeRecs = [{ inventory_item_id: 'i1', is_stale: false }];
    const sb = makeSbForSelect({ activeRecs, dismissedRecs: [], items: [rawItem('i1')] });
    const result = await selectEligibleItems(sb, 'org-1');
    expect(result.some((it) => it.id === 'i1')).toBe(false);
  });

  it('excludes an item dismissed within the return window', async () => {
    const recentDismissedAt = new Date(Date.now() - 5 * 86400 * 1000).toISOString();
    const dismissedRecs = [{ inventory_item_id: 'i1', dismissed_at: recentDismissedAt }];
    const sb = makeSbForSelect({
      activeRecs: [],
      dismissedRecs,
      items: [rawItem('i1')],
    });
    const result = await selectEligibleItems(sb, 'org-1');
    expect(result.some((it) => it.id === 'i1')).toBe(false);
  });

  it('re-includes an item dismissed outside the return window', async () => {
    const oldDismissedAt = new Date(Date.now() - 45 * 86400 * 1000).toISOString();
    const dismissedRecs = [{ inventory_item_id: 'i1', dismissed_at: oldDismissedAt }];
    const sb = makeSbForSelect({
      activeRecs: [],
      dismissedRecs,
      items: [rawItem('i1')],
    });
    const result = await selectEligibleItems(sb, 'org-1');
    expect(result.some((it) => it.id === 'i1')).toBe(true);
  });
});

function makeResearchSweepSb({
  inventoryItems = [
    {
      id: 'i1',
      canonical_item_id: null,
      display_name: 'Gloves',
      category: null,
      quantity_on_hand: 3,
    },
  ],
  upsertFn = vi.fn().mockResolvedValue({ error: null }),
  updateFn = vi.fn().mockReturnThis(),
} = {}) {
  const rpc = vi.fn().mockResolvedValue({ data: 'rec-uuid', error: null });
  const from = vi.fn((table: string) => {
    const chain: Record<string, unknown> = {
      select: vi.fn(() => chain),
      eq: vi.fn(() => chain),
      filter: vi.fn(() => chain),
      in: vi.fn(() => chain),
      not: vi.fn(() => chain),
      is: vi.fn(() => chain),
      order: vi.fn(() => chain),
      limit: vi.fn(() => chain),
      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
      update: vi.fn(() => ({ eq: updateFn })),
      upsert: upsertFn,
      then: (onResolve: (val: unknown) => void) => {
        const dataMap: Record<string, unknown> = {
          inventory_items: inventoryItems,
          recommendations: [],
          org_settings: null,
          vendors: [],
          vendor_prices: [],
          item_identifiers: [],
          reorder_threshold_proposals: [],
        };
        return Promise.resolve({ data: dataMap[table] ?? [], error: null }).then(onResolve);
      },
    };
    return chain;
  });
  return { sb: { from, rpc } as never, upsertFn };
}

describe('runResearchSweep non-retailer purge', () => {
  it('deletes cached prices and recs of vendors flagged is_retailer=false', async () => {
    const deletes: { table: string; filters: [string, unknown][] }[] = [];
    const rpc = vi.fn().mockResolvedValue({ data: 'rec-uuid', error: null });
    const from = vi.fn((table: string) => {
      const filters: [string, unknown][] = [];
      const chain: Record<string, unknown> = {
        select: vi.fn(() => chain),
        eq: vi.fn((col: string, val: unknown) => {
          filters.push([col, val]);
          return chain;
        }),
        in: vi.fn((col: string, val: unknown) => {
          filters.push([col, val]);
          return chain;
        }),
        filter: vi.fn((col: string, _op: string, val: unknown) => {
          filters.push([col, val]);
          return chain;
        }),
        not: vi.fn(() => chain),
        is: vi.fn(() => chain),
        order: vi.fn(() => chain),
        maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
        update: vi.fn(() => ({ eq: vi.fn().mockResolvedValue({ error: null }) })),
        upsert: vi.fn().mockResolvedValue({ error: null }),
        delete: vi.fn(() => {
          deletes.push({ table, filters });
          return chain;
        }),
        then: (onResolve: (val: unknown) => void) => {
          const isFlaggedVendorQuery =
            table === 'vendors' && filters.some(([c, v]) => c === 'is_retailer' && v === false);
          const dataMap: Record<string, unknown> = {
            inventory_items: [],
            recommendations: [],
            org_settings: null,
            vendors: isFlaggedVendorQuery ? [{ id: 'spam-1' }, { id: 'spam-2' }] : [],
            vendor_prices: [],
            item_identifiers: [],
          };
          return Promise.resolve({ data: dataMap[table] ?? [], error: null }).then(onResolve);
        },
      };
      return chain;
    });
    const sb = { from, rpc } as never;

    await runResearchSweep(sb, 'org-1', {}, vi.fn(), vi.fn());

    const priceDelete = deletes.find((d) => d.table === 'vendor_prices');
    const recDelete = deletes.find((d) => d.table === 'recommendations');
    expect(priceDelete?.filters).toEqual(
      expect.arrayContaining([
        ['organization_id', 'org-1'],
        ['vendor_id', ['spam-1', 'spam-2']],
      ]),
    );
    expect(recDelete?.filters).toEqual(
      expect.arrayContaining([
        ['organization_id', 'org-1'],
        ['suggested_vendor_id', ['spam-1', 'spam-2']],
      ]),
    );
  });

  it('deletes nothing when no vendor is flagged', async () => {
    const deletes: string[] = [];
    const { sb } = makeResearchSweepSb();
    const origFrom = (sb as { from: (t: string) => Record<string, unknown> }).from;
    (sb as { from: unknown }).from = (table: string) => {
      const chain = origFrom(table);
      chain.delete = () => {
        deletes.push(table);
        return chain;
      };
      return chain;
    };

    await runResearchSweep(sb, 'org-1', {}, vi.fn(), vi.fn());
    expect(deletes).toEqual([]);
  });
});

// Two stamps: buy.last_scanned_at throttles the Buy page's auto-scan, so every
// run with items moves it; buy.last_scan_answered_at is what the "scanned" label
// reads, so it moves only when research answered for an item (PM-540).
describe('runResearchSweep scan stamps', () => {
  const stamps = (upsertFn: ReturnType<typeof vi.fn>) =>
    upsertFn.mock.calls.flatMap(([rows, opts]) =>
      (Array.isArray(rows) ? rows : [rows]).map((row) => ({
        ...(row as { organization_id: string; key: string; value: unknown }),
        onConflict: (opts as { onConflict?: string } | undefined)?.onConflict,
      })),
    );
  const stampedKeys = (upsertFn: ReturnType<typeof vi.fn>) => stamps(upsertFn).map((s) => s.key);

  it('stamps both, at the same time, when research found a price', async () => {
    const { sb, upsertFn } = makeResearchSweepSb();
    await runResearchSweep(sb, 'org-1', {}, (): Promise<ResearchedOffer> =>
      Promise.resolve({ vendorName: 'CheapCo', unitPrice: 5, shipping: 0 }),
    );

    const written = stamps(upsertFn);
    expect(written.map((s) => s.key)).toEqual(['buy.last_scanned_at', 'buy.last_scan_answered_at']);
    for (const s of written) {
      expect(s).toMatchObject({ organization_id: 'org-1', onConflict: 'organization_id,key' });
      expect(s.value).toBe(written[0]?.value);
    }
  });

  it('stamps both when research answered, even with no price found', async () => {
    const { sb, upsertFn } = makeResearchSweepSb();
    const research: ResearchFn = vi.fn().mockResolvedValue(null);

    await runResearchSweep(sb, 'org-1', {}, research, vi.fn().mockResolvedValue(null));

    expect(stampedKeys(upsertFn)).toEqual(['buy.last_scanned_at', 'buy.last_scan_answered_at']);
  });

  it('stamps only the auto-scan throttle when every item failed', async () => {
    const { sb, upsertFn } = makeResearchSweepSb();
    const research: ResearchFn = vi.fn().mockRejectedValue(new Error('search down'));

    const res = await runResearchSweep(sb, 'org-1', {}, research, vi.fn());

    expect(research).toHaveBeenCalled();
    expect(res.skipped.map((s) => s.reason)).toContain('search down');
    expect(stampedKeys(upsertFn)).toEqual(['buy.last_scanned_at']);
  });

  // A rate-limited store search checked nothing, so it is a failure, not an
  // answer of "no price found".
  it('stamps only the auto-scan throttle when every store search was rate-limited', async () => {
    const { sb, upsertFn } = makeResearchSweepSb();
    const research: ResearchFn = vi.fn().mockRejectedValue(new ResearchRateLimitedError());

    const res = await runResearchSweep(sb, 'org-1', {}, research, vi.fn());

    expect(research).toHaveBeenCalled();
    expect(res.skipped.map((s) => s.reason)).toEqual([new ResearchRateLimitedError().message]);
    expect(res.skipped[0]?.reason).toMatch(/rate.limit/i);
    expect(stampedKeys(upsertFn)).toEqual(['buy.last_scanned_at']);
  });

  it('stamps only the auto-scan throttle when every item was skipped for AI credit', async () => {
    const { sb, upsertFn } = makeResearchSweepSb();
    const research: ResearchFn = vi.fn();

    await runResearchSweep(
      sb,
      'org-1',
      { hasCredit: () => Promise.resolve(false) },
      research,
      vi.fn(),
    );

    expect(research).not.toHaveBeenCalled();
    expect(stampedKeys(upsertFn)).toEqual(['buy.last_scanned_at']);
  });

  it('stamps nothing when no item was eligible', async () => {
    const { sb, upsertFn } = makeResearchSweepSb({ inventoryItems: [] });

    await runResearchSweep(sb, 'org-1', {}, vi.fn(), vi.fn());

    expect(stampedKeys(upsertFn)).toEqual([]);
  });
});

// Minimal Supabase mock that returns the given eligible items for research
// sweep tests (defaults to a single item, so existing callers are unchanged).
function makeMinimalResearchSb(rpc: ReturnType<typeof vi.fn>, itemIds: string[] = ['i1']) {
  const from = vi.fn((table: string) => {
    const createChainable = () => ({
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      filter: vi.fn().mockReturnThis(),
      is: vi.fn().mockReturnThis(),
      in: vi.fn().mockReturnThis(),
      not: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      update: vi.fn().mockReturnThis(),
      upsert: vi.fn().mockResolvedValue({ error: null }),
      maybeSingle: vi.fn().mockResolvedValue({ data: null }),
      then: (onResolve: (val: unknown) => void) => {
        let returnData: unknown = null;
        if (table === 'inventory_items') {
          returnData = itemIds.map((id) => ({
            id,
            canonical_item_id: null,
            display_name: id === 'i1' ? 'Gloves' : id,
            category: null,
            quantity_on_hand: 5,
          }));
        } else if (table === 'recommendations') {
          returnData = [];
        } else if (table === 'vendor_prices') {
          returnData = itemIds.map((id) => ({ inventory_item_id: id, unit_price: 10 }));
        } else if (table === 'item_identifiers') {
          returnData = [];
        } else if (table === 'org_settings') {
          returnData = null;
        }
        return Promise.resolve({ data: returnData, error: null }).then(onResolve);
      },
    });
    return createChainable();
  });
  return { from, rpc } as never;
}

describe('runResearchSweep — AI credit gate', () => {
  it('does not research an item when the org has no AI credit left', async () => {
    // The gate has to sit INSIDE the per-item loop. Every caller before this
    // checked at most once per sweep — and POST /api/buy/research never checked
    // at all — so an org at zero could still spend a whole batch of Claude +
    // Tavily calls it cannot pay for.
    const rpc = vi.fn().mockResolvedValue({ error: null });
    const sb = makeMinimalResearchSb(rpc);
    const research: ResearchFn = vi.fn();
    const equivalentResearch: ResearchFn = vi.fn();

    const res = await runResearchSweep(
      sb,
      'org-1',
      { hasCredit: () => Promise.resolve(false) },
      research,
      equivalentResearch,
    );

    expect(research).not.toHaveBeenCalled();
    expect(equivalentResearch).not.toHaveBeenCalled();
    expect(res.researched).toBe(0);
    expect(res.created).toBe(0);
    // Reported, not silent: a batch that shrinks for billing reasons must be
    // distinguishable from one that found nothing to do.
    expect(res.skipped.map((s) => s.reason)).toContain('ai credit exhausted');
  });

  it('researches normally while credit remains', async () => {
    const rpc = vi.fn().mockResolvedValue({ error: null });
    const sb = makeMinimalResearchSb(rpc);
    const research: ResearchFn = vi.fn().mockResolvedValue({
      vendorName: 'CheapCo',
      unitPrice: 7,
      packSize: 1,
      shipping: 0,
    });

    const res = await runResearchSweep(
      sb,
      'org-1',
      { hasCredit: () => Promise.resolve(true) },
      research,
      vi.fn(),
    );

    expect(research).toHaveBeenCalled();
    expect(res.researched).toBe(1);
  });

  it('stops consulting the balance once it has latched exhausted', async () => {
    // One DB round-trip per remaining item would be pure waste after the answer
    // can no longer change.
    const rpc = vi.fn().mockResolvedValue({ error: null });
    const sb = makeMinimalResearchSb(rpc);
    const hasCredit = vi.fn().mockResolvedValue(false);

    await runResearchSweep(sb, 'org-1', { hasCredit }, vi.fn(), vi.fn());
    expect(hasCredit).toHaveBeenCalledTimes(1);
  });

  it('gates per item mid-sweep: researches while credit lasts, then skips the rest', async () => {
    // The whole point of the per-item gate (commit b786c717): an org with credit
    // for the first item but not the second must research ONE and skip the other
    // — not spend the whole batch (a single up-front check) nor skip it all (a
    // check hoisted before any item could run). Two eligible items, credit that
    // runs out after the first.
    const rpc = vi.fn().mockResolvedValue({ error: null });
    const sb = makeMinimalResearchSb(rpc, ['i1', 'i2']);
    const research: ResearchFn = vi.fn().mockResolvedValue({
      vendorName: 'CheapCo',
      unitPrice: 7,
      packSize: 1,
      shipping: 0,
    });
    const hasCredit = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);

    const res = await runResearchSweep(sb, 'org-1', { hasCredit }, research, vi.fn());

    // Exactly one item researched, exactly one skipped for credit — not zero
    // (up-front check would have missed the mid-sweep exhaustion) and not two
    // (a hoisted check would have skipped the first too).
    expect(research).toHaveBeenCalledTimes(1);
    expect(res.researched).toBe(1);
    expect(res.skipped.filter((s) => s.reason === 'ai credit exhausted')).toHaveLength(1);
  });
});

describe('runResearchSweep', () => {
  it('writes exact_match recs for same-product research hits', async () => {
    const rpc = vi.fn().mockResolvedValue({ error: null });
    const sb = makeMinimalResearchSb(rpc);
    const research: ResearchFn = vi.fn().mockResolvedValue({
      vendorName: 'CheapCo',
      unitPrice: 7,
      packSize: 1,
      shipping: 0,
    });
    const equivalentResearch: ResearchFn = vi.fn();

    await runResearchSweep(sb, 'org-1', {}, research, equivalentResearch);

    expect(rpc).toHaveBeenCalledWith(
      'engine_upsert_savings_rec',
      expect.objectContaining({ p_kind: 'exact_match' }),
    );
    expect(equivalentResearch).not.toHaveBeenCalled();
  });

  it('falls back to equivalent research when same-product has no savings', async () => {
    const rpc = vi.fn().mockResolvedValue({ error: null });
    const sb = makeMinimalResearchSb(rpc);
    const research: ResearchFn = vi.fn().mockResolvedValue({
      vendorName: 'Pricey',
      unitPrice: 99,
    });
    const equivalentResearch: ResearchFn = vi.fn().mockResolvedValue({
      vendorName: 'GenericCo',
      unitPrice: 5,
      packSize: 1,
      shipping: 0,
      notes: 'Generic | Same function',
    });

    await runResearchSweep(sb, 'org-1', {}, research, equivalentResearch);

    expect(equivalentResearch).toHaveBeenCalled();
    expect(rpc).toHaveBeenCalledWith(
      'engine_upsert_savings_rec',
      expect.objectContaining({ p_kind: 'equivalent' }),
    );
  });

  it('caches each alternate offer via engine_cache_vendor_price after writing the rec', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: 'rec-uuid', error: null });
    const sb = makeMinimalResearchSb(rpc);
    const research: ResearchFn = vi.fn().mockResolvedValue({
      vendorName: 'CheapCo',
      unitPrice: 7,
      packSize: 1,
      shipping: 0,
      alternates: [
        { vendorName: 'AltCo', unitPrice: 8, packSize: 1, shipping: 0 },
        { vendorName: 'ThirdCo', unitPrice: 9, packSize: 1, shipping: 0 },
      ],
    });

    await runResearchSweep(sb, 'org-1', {}, research, vi.fn());

    expect(rpc).toHaveBeenCalledWith(
      'engine_upsert_savings_rec',
      expect.objectContaining({ p_vendor_name: 'CheapCo' }),
    );
    expect(rpc).toHaveBeenCalledWith(
      'engine_cache_vendor_price',
      expect.objectContaining({ p_vendor_name: 'AltCo', p_unit_price: 8 }),
    );
    expect(rpc).toHaveBeenCalledWith(
      'engine_cache_vendor_price',
      expect.objectContaining({ p_vendor_name: 'ThirdCo', p_unit_price: 9 }),
    );
  });

  it('uses urgency context from opts when provided', async () => {
    const rpc = vi.fn().mockResolvedValue({ error: null });
    const sb = makeMinimalResearchSb(rpc);
    const research: ResearchFn = vi.fn().mockResolvedValue({
      vendorName: 'CheapCo',
      unitPrice: 7,
      packSize: 1,
      shipping: 0,
    });
    const urgencyContext = new Map([
      ['i1', { urgency: 'critical' as const, daysUntilStockout: 2 }],
    ]);

    await runResearchSweep(sb, 'org-1', { urgencyContext }, research, vi.fn());

    expect(rpc).toHaveBeenCalledWith(
      'engine_upsert_savings_rec',
      expect.objectContaining({ p_urgency_level: 'critical', p_days_until_stockout: 2 }),
    );
  });
});

// Supabase mock with N eligible items (each with a current price) for concurrency tests.
function makeManyItemsSb(n: number, rpc: ReturnType<typeof vi.fn>) {
  const items = Array.from({ length: n }, (_, i) => ({
    id: `i${i}`,
    canonical_item_id: null,
    display_name: `Item ${i}`,
    category: null,
    quantity_on_hand: 5,
  }));
  const prices = items.map((it) => ({ inventory_item_id: it.id, unit_price: 10 }));
  const from = vi.fn((table: string) => {
    const createChainable = () => ({
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      filter: vi.fn().mockReturnThis(),
      is: vi.fn().mockReturnThis(),
      in: vi.fn().mockReturnThis(),
      not: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      update: vi.fn(() => ({ eq: vi.fn().mockResolvedValue({ error: null }) })),
      upsert: vi.fn().mockResolvedValue({ error: null }),
      maybeSingle: vi.fn().mockResolvedValue({ data: null }),
      then: (onResolve: (val: unknown) => void) => {
        const dataMap: Record<string, unknown> = {
          inventory_items: items,
          recommendations: [],
          vendor_prices: prices,
          item_identifiers: [],
          org_settings: null,
          vendors: [],
        };
        return Promise.resolve({ data: dataMap[table] ?? [], error: null }).then(onResolve);
      },
    });
    return createChainable();
  });
  return { from, rpc } as never;
}

describe('runResearchSweep bounded concurrency', () => {
  it('runs items in parallel up to the limit, and one failing item does not abort the sweep', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: 'rec-uuid', error: null });
    const sb = makeManyItemsSb(10, rpc);

    let inFlight = 0;
    let peak = 0;
    const research: ResearchFn = vi.fn(async (it: ItemToResearch) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      if (it.id === 'i3') throw new Error('boom');
      return { vendorName: 'CheapCo', unitPrice: 7, packSize: 1, shipping: 0 };
    });

    const result = await runResearchSweep(sb, 'org-1', {}, research, vi.fn());

    expect(result.researched).toBe(10);
    expect(result.created).toBe(9);
    expect(result.skipped).toEqual([{ item: 'Item 3', reason: 'boom' }]);
    expect(peak).toBeGreaterThan(1); // actually parallel…
    expect(peak).toBeLessThanOrEqual(4); // …but bounded by the default limit
  });

  it('respects BUY_RESEARCH_CONCURRENCY when set', async () => {
    process.env.BUY_RESEARCH_CONCURRENCY = '1';
    try {
      const rpc = vi.fn().mockResolvedValue({ data: 'rec-uuid', error: null });
      const sb = makeManyItemsSb(4, rpc);

      let inFlight = 0;
      let peak = 0;
      const research: ResearchFn = vi.fn(async () => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 2));
        inFlight--;
        return { vendorName: 'CheapCo', unitPrice: 7, packSize: 1, shipping: 0 };
      });

      const result = await runResearchSweep(sb, 'org-1', {}, research, vi.fn());

      expect(result.researched).toBe(4);
      expect(peak).toBe(1);
    } finally {
      delete process.env.BUY_RESEARCH_CONCURRENCY;
    }
  });

  it('stops scheduling items when upstream quota is exhausted', async () => {
    process.env.BUY_RESEARCH_CONCURRENCY = '1';
    try {
      const rpc = vi.fn().mockResolvedValue({ data: 'rec-uuid', error: null });
      const sb = makeManyItemsSb(3, rpc);
      const research = vi
        .fn()
        .mockResolvedValueOnce(offer())
        .mockRejectedValueOnce(new UpstreamQuotaError())
        .mockResolvedValueOnce(offer());

      await expect(runResearchSweep(sb, 'org-1', {}, research, vi.fn())).rejects.toBeInstanceOf(
        UpstreamQuotaError,
      );
      expect(research).toHaveBeenCalledTimes(2);
    } finally {
      delete process.env.BUY_RESEARCH_CONCURRENCY;
    }
  });

  it('settles in-flight work but does not start queued items after concurrent quota exhaustion', async () => {
    process.env.BUY_RESEARCH_CONCURRENCY = '2';
    try {
      const rpc = vi.fn().mockResolvedValue({ data: 'rec-uuid', error: null });
      const sb = makeManyItemsSb(4, rpc);
      const started: string[] = [];
      const settled: string[] = [];
      const inFlight = deferred();
      const quotaAttempt = deferred();
      const research: ResearchFn = vi.fn(async (itemToResearch: ItemToResearch) => {
        started.push(itemToResearch.id);
        if (itemToResearch.id === 'i0') {
          await inFlight.promise;
          settled.push(itemToResearch.id);
          return offer();
        }
        if (itemToResearch.id === 'i1') {
          quotaAttempt.resolve();
          throw new UpstreamQuotaError();
        }
        return offer();
      });

      const outcomePromise = runResearchSweep(sb, 'org-1', {}, research, vi.fn()).then(
        () => ({ error: null }),
        (error: unknown) => ({ error }),
      );
      await quotaAttempt.promise;
      // Let the worker handling i1 observe and record the rejection while i0
      // remains blocked, making i2/i3 genuinely queued at the failure boundary.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(started).toEqual(['i0', 'i1']);

      inFlight.resolve();
      const outcome = await outcomePromise;
      // Flush any incorrectly surviving worker before asserting no queued start.
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(outcome.error).toBeInstanceOf(UpstreamQuotaError);
      expect(settled).toEqual(['i0']);
      // Count the WRITES specifically. `rpc` is the shared Supabase mock, so a
      // bare call count also picks up the per-item ai_credit_state reads and
      // stops measuring what this test is about: exactly one rec was written.
      expect(rpc.mock.calls.filter(([name]) => name === 'engine_upsert_savings_rec')).toHaveLength(
        1,
      );
      expect(started).toEqual(['i0', 'i1']);
    } finally {
      delete process.env.BUY_RESEARCH_CONCURRENCY;
    }
  });
});
