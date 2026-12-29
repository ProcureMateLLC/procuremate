import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  MergeCommandError,
  MergePairLoadError,
  mergeDuplicateProducts,
  resolveMergePair,
} from '../merge-command';

vi.mock('@/lib/audit/log', () => ({ audit: vi.fn().mockResolvedValue(undefined) }));
import { audit } from '@/lib/audit/log';

const LOSER = '11111111-1111-4111-8111-111111111111';
const SURVIVOR = '22222222-2222-4222-8222-222222222222';
const CANON_A = '33333333-3333-4333-8333-333333333333';
const CANON_B = '44444444-4444-4444-8444-444444444444';

const SESSION = {
  userId: 'u-1',
  email: 'owner@acme.test',
  organizationId: 'org-1',
  organizationName: 'Acme',
  vertical: 'nursing_home',
  role: 'owner',
} as Parameters<typeof mergeDuplicateProducts>[1];

interface Row {
  id: string;
  canonical_item_id: string | null;
  display_name: string;
}

/**
 * The `.select().in().is()` read the command uses to load the picked pair,
 * recording what it was filtered by — RLS is what scopes it, so the filters
 * are the whole contract.
 */
function stubClient(
  rows: Row[],
  opts: { loadError?: { message: string } } = {},
): {
  sb: Parameters<typeof mergeDuplicateProducts>[0];
  rpc: ReturnType<typeof vi.fn>;
  filters: [string, unknown[]][];
} {
  const filters: [string, unknown[]][] = [];
  const chain: Record<string, unknown> = {};
  for (const fn of ['select', 'in'] as const) {
    chain[fn] = vi.fn((...args: unknown[]) => {
      filters.push([fn, args]);
      return chain;
    });
  }
  chain.is = vi.fn((...args: unknown[]) => {
    filters.push(['is', args]);
    return Promise.resolve({ data: opts.loadError ? null : rows, error: opts.loadError ?? null });
  });
  const rpc = vi.fn();
  const from = vi.fn((table: string) => {
    filters.push(['from', [table]]);
    return chain;
  });
  return {
    sb: { from, rpc } as unknown as Parameters<typeof mergeDuplicateProducts>[0],
    rpc,
    filters,
  };
}

function pair(): Row[] {
  return [
    { id: LOSER, canonical_item_id: CANON_A, display_name: 'SunnyD' },
    { id: SURVIVOR, canonical_item_id: CANON_B, display_name: 'Sunny D' },
  ];
}

const SUMMARY = { rows_combined: 2, rows_repointed: 1, survivor_total_quantity: 30 };

beforeEach(() => {
  vi.clearAllMocks();
});

describe('resolveMergePair', () => {
  it('maps the two picked rows to the two canonical products, reading nothing else', async () => {
    const { sb, rpc, filters } = stubClient(pair());
    await expect(
      resolveMergePair(sb, { loserItemId: LOSER, survivorItemId: SURVIVOR }),
    ).resolves.toEqual({
      loser: { id: LOSER, canonicalItemId: CANON_A, displayName: 'SunnyD' },
      survivor: { id: SURVIVOR, canonicalItemId: CANON_B, displayName: 'Sunny D' },
      loserCanonicalId: CANON_A,
      survivorCanonicalId: CANON_B,
    });
    expect(filters).toContainEqual(['from', ['inventory_items']]);
    expect(filters).toContainEqual(['in', ['id', [LOSER, SURVIVOR]]]);
    expect(filters).toContainEqual(['is', ['removed_at', null]]);
    // The card builder calls this: resolving must never write.
    expect(rpc).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('pairs the rows by id, whichever order the read returns them in', async () => {
    const { sb } = stubClient(pair().reverse());
    const resolved = await resolveMergePair(sb, {
      loserItemId: LOSER,
      survivorItemId: SURVIVOR,
    });
    expect(resolved.loserCanonicalId).toBe(CANON_A);
    expect(resolved.survivorCanonicalId).toBe(CANON_B);
  });

  // The engine's own refusal sentences, verbatim from validateMergePair — the
  // text the merge dialog has always shown and the receipt now relays.
  it.each([
    {
      what: 'a row RLS did not return (missing, removed, or another org’s)',
      rows: [{ id: LOSER, canonical_item_id: CANON_A, display_name: 'SunnyD' }],
      ids: { loserItemId: LOSER, survivorItemId: SURVIVOR },
      reason: 'Item not found.',
      notFound: true,
    },
    {
      what: 'the same row on both sides',
      rows: [{ id: LOSER, canonical_item_id: CANON_A, display_name: 'SunnyD' }],
      ids: { loserItemId: LOSER, survivorItemId: LOSER },
      reason: 'Pick two different items.',
      notFound: false,
    },
    {
      what: 'a help-me row with no canonical',
      rows: [
        { id: LOSER, canonical_item_id: null, display_name: 'Unknown thing' },
        { id: SURVIVOR, canonical_item_id: CANON_B, display_name: 'Sunny D' },
      ],
      ids: { loserItemId: LOSER, survivorItemId: SURVIVOR },
      reason: 'Items that still need identifying cannot be merged.',
      notFound: false,
    },
    {
      what: 'two rows of the same product',
      rows: [
        { id: LOSER, canonical_item_id: CANON_A, display_name: 'Sunny D' },
        { id: SURVIVOR, canonical_item_id: CANON_A, display_name: 'Sunny D' },
      ],
      ids: { loserItemId: LOSER, survivorItemId: SURVIVOR },
      reason: 'These are already the same product.',
      notFound: false,
    },
  ])('refuses $what with "$reason"', async ({ rows, ids, reason, notFound }) => {
    const { sb, rpc } = stubClient(rows);
    await expect(resolveMergePair(sb, ids)).rejects.toMatchObject({
      name: 'MergeCommandError',
      message: reason,
      notFound,
    });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('raises a load failure as a fault carrying the raw PostgREST error', async () => {
    const pgError = { message: 'connection reset', code: '08006', details: null, hint: null };
    const { sb, rpc } = stubClient([], { loadError: pgError });
    await expect(
      resolveMergePair(sb, { loserItemId: LOSER, survivorItemId: SURVIVOR }),
    ).rejects.toMatchObject({ name: 'MergePairLoadError', pgError });
    await expect(
      resolveMergePair(sb, { loserItemId: LOSER, survivorItemId: SURVIVOR }),
    ).rejects.toBeInstanceOf(MergePairLoadError);
    expect(rpc).not.toHaveBeenCalled();
  });
});

describe('mergeDuplicateProducts', () => {
  it('merges the two products, audits the merge, and returns the engine’s own summary', async () => {
    const { sb, rpc } = stubClient(pair());
    rpc.mockResolvedValue({ data: SUMMARY, error: null });

    await expect(
      mergeDuplicateProducts(sb, SESSION, { loserItemId: LOSER, survivorItemId: SURVIVOR }),
    ).resolves.toEqual({
      summary: SUMMARY,
      loser: { id: LOSER, canonicalItemId: CANON_A, displayName: 'SunnyD' },
      survivor: { id: SURVIVOR, canonicalItemId: CANON_B, displayName: 'Sunny D' },
    });

    // The engine is product-level: the row ids pick the pair, the canonical ids
    // are what it merges.
    expect(rpc).toHaveBeenCalledWith('merge_inventory_skus', {
      p_loser_canonical_id: CANON_A,
      p_survivor_canonical_id: CANON_B,
    });
    expect(audit).toHaveBeenCalledWith(SESSION, 'bulk_inventory_action', {
      target_type: 'inventory_items',
      target_id: SURVIVOR,
      metadata: {
        action: 'merge_skus',
        loser_item_id: LOSER,
        survivor_item_id: SURVIVOR,
        loser_canonical_id: CANON_A,
        survivor_canonical_id: CANON_B,
        ...SUMMARY,
      },
    });
  });

  it('refuses a bad pair before the engine runs, and audits nothing', async () => {
    const { sb, rpc } = stubClient([{ id: LOSER, canonical_item_id: CANON_A, display_name: 'X' }]);
    await expect(
      mergeDuplicateProducts(sb, SESSION, { loserItemId: LOSER, survivorItemId: SURVIVOR }),
    ).rejects.toBeInstanceOf(MergeCommandError);
    expect(rpc).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('lets the RPC’s own prefixed refusal through untouched, and audits nothing', async () => {
    const { sb, rpc } = stubClient(pair());
    rpc.mockResolvedValue({ data: null, error: { message: 'forbidden: capability' } });
    await expect(
      mergeDuplicateProducts(sb, SESSION, { loserItemId: LOSER, survivorItemId: SURVIVOR }),
    ).rejects.toThrow('forbidden: capability');
    expect(audit).not.toHaveBeenCalled();
  });
});
