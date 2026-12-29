import { describe, it, expect, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { fakeFrom } from '@/tests/helpers/fake-supabase';
import { resolveOrCreateCanonical } from '../resolve-canonical';

/**
 * The resolver's reads through the filter-applying fake: the keyset-paged
 * catalog, the by-id fetches (`.eq('id', …).maybeSingle()`) and the org's
 * redirects. `from` stays a vi.fn so a test can see which tables were read.
 */
const sbWith = (
  rows: Record<string, unknown>[],
  redirects: { from_canonical_item_id: string; to_canonical_item_id: string }[] = [],
) =>
  ({
    from: vi.fn(fakeFrom({ canonical_items: rows, canonical_redirects: redirects })),
  }) as unknown as SupabaseClient & { from: ReturnType<typeof vi.fn> };

const serviceWith = (result: {
  data: { id: string; canonical_name?: string; category?: string; unit_of_measure?: string } | null;
  error: { message: string; code?: string } | null;
}) =>
  ({
    rpc: vi.fn((_name: string, args: Record<string, unknown>) => ({
      single: () =>
        Promise.resolve({
          ...result,
          data: result.data
            ? {
                canonical_name: args.p_name,
                alt_names: [args.p_alt_name],
                category: args.p_category,
                unit_of_measure: args.p_unit,
                ...result.data,
              }
            : null,
        }),
    })),
  }) as unknown as SupabaseClient;

const mockRpc = (c: SupabaseClient): ReturnType<typeof vi.fn> =>
  (c as unknown as { rpc: ReturnType<typeof vi.fn> }).rpc;

/** The mocks' `from` IS a vi.fn; reading it through a property-typed cast keeps
 *  `unbound-method` quiet (SupabaseClient declares `from` as a method). */
const mockFrom = (c: SupabaseClient): ReturnType<typeof vi.fn> =>
  (c as unknown as { from: ReturnType<typeof vi.fn> }).from;

const gloves = {
  id: 'c-1',
  canonical_name: 'Gloves',
  alt_names: [],
  category: null,
  unit_of_measure: null,
};

describe('resolveOrCreateCanonical', () => {
  it('returns the matched canonical id + tidy name and never inserts', async () => {
    const service = serviceWith({ data: { id: 'unused' }, error: null });
    const res = await resolveOrCreateCanonical(sbWith([gloves]), service, {
      vertical: 'other',
      displayName: 'gloves',
    });
    expect(res).toEqual({ id: 'c-1', displayName: 'Gloves', category: null, unit: null });
    expect(mockRpc(service)).not.toHaveBeenCalled();
  });

  it('auto-creates a canonical on a miss and returns the new id + title-cased name', async () => {
    const service = serviceWith({ data: { id: 'c-new' }, error: null });
    const res = await resolveOrCreateCanonical(sbWith([]), service, {
      vertical: 'other',
      displayName: 'memory foam bed',
      category: 'bedding',
      unit: 'ea',
    });
    expect(res).toEqual({
      id: 'c-new',
      displayName: 'Memory Foam Bed',
      category: 'bedding',
      unit: 'ea',
    });
    expect(mockRpc(service)).toHaveBeenCalledWith('resolve_exact_canonical_product', {
      p_name: 'Memory Foam Bed',
      p_alt_name: 'memory foam bed',
      p_vertical: 'other',
      p_category: 'bedding',
      p_unit: 'ea',
      p_expected_catalog: [],
    });
  });

  it.each([
    ['Soap Bars', 'Soap Bar'],
    ['A & B Soap', 'A and B Soap'],
    ["Tom's Soap", 'Toms Soap'],
  ])(
    'reloads a changed catalog before creating a normalized duplicate: %s',
    async (input, stored) => {
      const cameraProduct = {
        id: 'camera-created',
        canonical_name: stored,
        alt_names: [],
        category: 'supplies',
        unit_of_measure: 'each',
      };
      const staleCatalog: (typeof cameraProduct)[] = [];
      const service = serviceWith({
        data: null,
        error: { code: 'PT409', message: 'catalog changed during product resolution' },
      });
      const result = await resolveOrCreateCanonical(sbWith([cameraProduct]), service, {
        vertical: 'other',
        displayName: input,
        canonicals: staleCatalog,
      });
      expect(result.id).toBe('camera-created');
      expect(mockRpc(service)).toHaveBeenCalledTimes(1);
      expect(staleCatalog).toEqual([cameraProduct]);
    },
  );

  it('reloads every catalog page after an HTTP conflict before retrying a new product', async () => {
    const rows = Array.from({ length: 1001 }, (_, i) => ({
      ...gloves,
      id: `existing-${i}`,
      canonical_name: `Unrelated Supply ${i}`,
    }));
    const prefetched = rows.slice(0, 1000);
    const service = serviceWith({ data: { id: 'new-product' }, error: null });
    mockRpc(service).mockReturnValueOnce({
      single: () =>
        Promise.resolve({
          data: null,
          error: { code: 'PT409', message: 'catalog changed during product resolution' },
        }),
    });

    const result = await resolveOrCreateCanonical(sbWith(rows), service, {
      vertical: 'other',
      displayName: 'Cedar Soap',
      canonicals: prefetched,
    });

    expect(result.id).toBe('new-product');
    expect(mockRpc(service)).toHaveBeenCalledTimes(2);
    expect(mockRpc(service).mock.calls[0]?.[1]).toHaveProperty('p_expected_catalog.length', 1000);
    expect(mockRpc(service).mock.calls[1]?.[1]).toHaveProperty('p_expected_catalog.length', 1001);
    expect(prefetched).toHaveLength(1002);
  });

  it('bounds retries when the catalog keeps changing', async () => {
    const service = serviceWith({
      data: null,
      error: { code: 'PT409', message: 'catalog changed during product resolution' },
    });
    await expect(
      resolveOrCreateCanonical(sbWith([]), service, {
        vertical: 'other',
        displayName: 'Cedar Soap',
        canonicals: [],
      }),
    ).rejects.toThrow('The product list changed while adding this item');
    expect(mockRpc(service)).toHaveBeenCalledTimes(2);
  });

  it('loads beyond the first catalog page before deciding a product is new', async () => {
    const rows = Array.from({ length: 1000 }, (_, i) => ({
      ...gloves,
      id: `existing-${i}`,
      canonical_name: `Unrelated Product ${i}`,
    }));
    rows.push({ ...gloves, id: 'last-page', canonical_name: 'Cedar Soap' });
    const service = serviceWith({ data: { id: 'unused' }, error: null });
    const result = await resolveOrCreateCanonical(sbWith(rows), service, {
      vertical: 'other',
      displayName: 'Cedar Soap',
    });
    expect(result.id).toBe('last-page');
    expect(mockRpc(service)).not.toHaveBeenCalled();
  });

  it('uses the canonical returned by the atomic recheck when its earlier catalog snapshot was stale', async () => {
    const service = serviceWith({
      data: {
        id: 'camera-created',
        canonical_name: 'Memory Foam Bed',
        category: 'bedding',
        unit_of_measure: 'bed',
      },
      error: null,
    });
    const result = await resolveOrCreateCanonical(sbWith([]), service, {
      vertical: 'other',
      displayName: 'memory foam bed',
    });
    expect(result).toEqual({
      id: 'camera-created',
      displayName: 'Memory Foam Bed',
      category: 'bedding',
      unit: 'bed',
    });
  });

  it('uses a pre-fetched canonical list without re-fetching the catalog', async () => {
    // No redirects configured — sb.from IS called for the followRedirect check
    // (a separate, per-item lookup independent of the catalog fetch), but never
    // to re-fetch the pre-fetched canonical_items catalog.
    const sb = sbWith([]);
    const service = serviceWith({ data: { id: 'x' }, error: null });
    const res = await resolveOrCreateCanonical(sb, service, {
      vertical: 'other',
      displayName: 'gloves',
      canonicals: [gloves],
    });
    expect(res.id).toBe('c-1');
    expect(mockFrom(sb)).not.toHaveBeenCalledWith('canonical_items');
  });

  it('folds a near-duplicate (typo) re-add onto the existing canonical instead of creating a new one', async () => {
    const service = serviceWith({ data: { id: 'should-not-insert' }, error: null });
    const res = await resolveOrCreateCanonical(
      sbWith([{ ...gloves, canonical_name: 'Mountain Dew' }]),
      service,
      {
        vertical: 'other',
        displayName: 'Mountian Dew', // transposed typo of the existing product
      },
    );
    expect(res.id).toBe('c-1');
    expect(res.displayName).toBe('Mountain Dew'); // tidy existing name, not the typo
    expect(mockRpc(service)).not.toHaveBeenCalled(); // reused, no insert
  });

  it('registers a newly-created canonical in the shared list so a repeated name in one batch reuses it (merge-on-add, no duplicate SKU)', async () => {
    // No redirects configured — the second call matches the pushed canonical and
    // triggers a followRedirect lookup that finds nothing, unchanged behavior.
    const sb = sbWith([]);
    const service = serviceWith({ data: { id: 'c-mtn' }, error: null });
    // A batch (e.g. /api/chat/confirm) shares one catalog array across every row.
    const canonicals: Parameters<typeof resolveOrCreateCanonical>[2]['canonicals'] = [];

    const first = await resolveOrCreateCanonical(sb, service, {
      vertical: 'other',
      displayName: 'Mountain Dew',
      canonicals,
    });
    const second = await resolveOrCreateCanonical(sb, service, {
      vertical: 'other',
      displayName: 'mountain dew', // same product, different casing
      canonicals,
    });

    expect(first.id).toBe('c-mtn');
    expect(second.id).toBe('c-mtn'); // matched the pushed canonical, not a new insert
    expect(mockRpc(service)).toHaveBeenCalledTimes(1); // inserted exactly once
    expect(canonicals).toHaveLength(1);
  });

  it('normalizes phrasing drift before matching so two scans of the same product share one canonical (PM-412)', async () => {
    const sb = sbWith([]);
    const service = serviceWith({ data: { id: 'c-gloves' }, error: null });
    const canonicals: Parameters<typeof resolveOrCreateCanonical>[2]['canonicals'] = [];

    const first = await resolveOrCreateCanonical(sb, service, {
      vertical: 'other',
      displayName: 'Nitrile Examination Gloves, Size M, 100 count',
      canonicals,
    });
    const second = await resolveOrCreateCanonical(sb, service, {
      vertical: 'other',
      displayName: 'Medium Nitrile Exam Gloves (Box of 100)', // same product, different phrasing
      canonicals,
    });

    expect(first.displayName).toBe('Nitrile Exam Gloves Medium 100ct');
    expect(second.id).toBe(first.id); // matched the normalized canonical, no duplicate
    expect(mockRpc(service)).toHaveBeenCalledTimes(1); // inserted exactly once
  });

  it('never folds a real size difference onto an existing canonical (PM-412)', async () => {
    const sb = sbWith([]);
    const service = serviceWith({ data: { id: 'c-any' }, error: null });
    const canonicals: Parameters<typeof resolveOrCreateCanonical>[2]['canonicals'] = [];

    await resolveOrCreateCanonical(sb, service, {
      vertical: 'other',
      displayName: 'Nitrile Exam Gloves Medium 100ct',
      canonicals,
    });
    await resolveOrCreateCanonical(sb, service, {
      vertical: 'other',
      displayName: 'Nitrile Exam Gloves Large 100ct', // a genuinely different product
      canonicals,
    });

    expect(mockRpc(service)).toHaveBeenCalledTimes(2); // two canonicals created
    expect(canonicals).toHaveLength(2);
  });

  it('throws when the canonical insert fails', async () => {
    const service = serviceWith({ data: null, error: { message: 'db error' } });
    await expect(
      resolveOrCreateCanonical(sbWith([]), service, { vertical: 'other', displayName: 'x' }),
    ).rejects.toThrow(/could not register/i);
  });

  it('follows an org-scoped redirect: a match on a merged-away canonical returns the survivor', async () => {
    const survivor = {
      id: 'c-surv',
      canonical_name: 'Sunny D',
      alt_names: [],
      category: 'beverages',
      unit_of_measure: 'each',
    };
    const loser = { ...gloves, id: 'c-loser', canonical_name: 'SunnyD' };
    const service = serviceWith({ data: { id: 'unused' }, error: null });
    const res = await resolveOrCreateCanonical(
      sbWith(
        [loser, survivor],
        [{ from_canonical_item_id: 'c-loser', to_canonical_item_id: 'c-surv' }],
      ),
      service,
      { vertical: 'other', displayName: 'SunnyD' },
    );
    expect(res).toEqual({
      id: 'c-surv',
      displayName: 'Sunny D',
      category: 'beverages',
      unit: 'each',
    });
    expect(mockRpc(service)).not.toHaveBeenCalled();
  });

  it('returns the resolved canonical unchanged when no redirect exists', async () => {
    const service = serviceWith({ data: { id: 'unused' }, error: null });
    const res = await resolveOrCreateCanonical(sbWith([gloves], []), service, {
      vertical: 'other',
      displayName: 'gloves',
    });
    expect(res.id).toBe('c-1');
  });

  it('keeps the original resolution when the redirect target row is missing (dangling redirect)', async () => {
    const service = serviceWith({ data: { id: 'unused' }, error: null });
    const res = await resolveOrCreateCanonical(
      sbWith([gloves], [{ from_canonical_item_id: 'c-1', to_canonical_item_id: 'c-gone' }]),
      service,
      { vertical: 'other', displayName: 'gloves' },
    );
    expect(res.id).toBe('c-1');
  });

  // PM-411: a wording a reviewer mapped to a product resolves straight to it.
  it('resolves via a pre-fetched learned alias, outranking fuzzy matching', async () => {
    const gloves2 = {
      id: 'c-glove',
      canonical_name: 'Nitrile Exam Gloves Medium',
      alt_names: [],
      category: 'ppe',
      unit_of_measure: 'box',
    };
    const service = serviceWith({ data: { id: 'should-not-insert' }, error: null });
    const res = await resolveOrCreateCanonical(sbWith([gloves, gloves2]), service, {
      vertical: 'other',
      displayName: 'Purple Exam Gloves or Protective Supplies',
      aliases: [
        { alias: 'purple exam gloves or protective supplies', canonical_item_id: 'c-glove' },
      ],
    });
    expect(res.id).toBe('c-glove');
    expect(res.displayName).toBe('Nitrile Exam Gloves Medium');
    expect(mockRpc(service)).not.toHaveBeenCalled(); // learned, no insert
  });

  it('an alias resolution still follows an org redirect to the survivor', async () => {
    const survivor = {
      id: 'c-surv',
      canonical_name: 'Sunny D',
      alt_names: [],
      category: 'beverages',
      unit_of_measure: 'each',
    };
    const loser = { ...gloves, id: 'c-loser', canonical_name: 'SunnyD' };
    const service = serviceWith({ data: { id: 'unused' }, error: null });
    const res = await resolveOrCreateCanonical(sbWith([loser, survivor]), service, {
      vertical: 'other',
      displayName: 'that orange drink',
      aliases: [{ alias: 'that orange drink', canonical_item_id: 'c-loser' }],
      redirects: [{ from_canonical_item_id: 'c-loser', to_canonical_item_id: 'c-surv' }],
    });
    expect(res.id).toBe('c-surv');
  });

  it('ignores the alias tier entirely when neither orgId nor aliases are given', async () => {
    const service = serviceWith({ data: { id: 'unused' }, error: null });
    const res = await resolveOrCreateCanonical(sbWith([gloves]), service, {
      vertical: 'other',
      displayName: 'gloves',
    });
    expect(res.id).toBe('c-1'); // plain exact match, unchanged behavior
  });

  it('uses a pre-fetched redirects array instead of querying canonical_redirects', async () => {
    // The mock's canonical_redirects table is empty — if this hit the DB it
    // would find nothing and return the loser. It must consult the array arg.
    const survivor = {
      id: 'c-surv',
      canonical_name: 'Sunny D',
      alt_names: [],
      category: 'beverages',
      unit_of_measure: 'each',
    };
    const loser = { ...gloves, id: 'c-loser', canonical_name: 'SunnyD' };
    const service = serviceWith({ data: { id: 'unused' }, error: null });
    const sb = sbWith([loser, survivor]);
    const res = await resolveOrCreateCanonical(sb, service, {
      vertical: 'other',
      displayName: 'SunnyD',
      redirects: [{ from_canonical_item_id: 'c-loser', to_canonical_item_id: 'c-surv' }],
    });
    expect(res).toEqual({
      id: 'c-surv',
      displayName: 'Sunny D',
      category: 'beverages',
      unit: 'each',
    });
    expect(mockFrom(sb)).not.toHaveBeenCalledWith('canonical_redirects');
  });
});
