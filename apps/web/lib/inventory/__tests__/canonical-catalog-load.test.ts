import { describe, expect, it } from 'vitest';
import { fakeSupabase } from '@/tests/helpers/fake-supabase';
import { KEYSET_PAGE_SIZE } from '@/lib/supabase/read-all-pages';
import { CATALOG_READ_FAILED, loadCanonicalCatalog } from '../canonical-catalog-load';

/** One catalog row; zero-padded ids sort in the order the rows were made. */
function product(n: number, vertical = 'other') {
  return {
    id: `c-${String(n).padStart(5, '0')}`,
    canonical_name: `Product ${n}`,
    alt_names: [],
    category: 'consumable',
    unit_of_measure: 'each',
    vertical,
  };
}

describe('loadCanonicalCatalog', () => {
  it('reads every product in the vertical, past the 1,000 rows PostgREST returns per request', async () => {
    // The `other` catalog held 6,115 rows when this was written, and an
    // unpaged read matched names against an arbitrary 1,000 of them.
    const rows = Array.from({ length: 2 * KEYSET_PAGE_SIZE + 345 }, (_, n) => product(n));
    const { sb, queries } = fakeSupabase({ canonical_items: rows }, { maxRows: 1000 });

    const catalog = await loadCanonicalCatalog(sb, 'other');

    expect(catalog.map((c) => c.id)).toEqual(rows.map((r) => r.id));
    expect(catalog.at(-1)?.canonical_name).toBe('Product 1344');
    expect(queries).toHaveLength(3);
    for (const query of queries) {
      expect(query.table).toBe('canonical_items');
      expect(query.columns).toBe('id, canonical_name, alt_names, category, unit_of_measure');
      expect(query.calls).toContainEqual(['eq', 'vertical', 'other']);
      expect(query.calls).toContainEqual(['order', 'id', { ascending: true }]);
      expect(query.calls).toContainEqual(['limit', KEYSET_PAGE_SIZE]);
    }
    expect(queries[1]?.calls).toContainEqual(['gt', 'id', 'c-00499']);
    expect(queries[2]?.calls).toContainEqual(['gt', 'id', 'c-00999']);
  });

  it('leaves out the products of other verticals', async () => {
    const { sb } = fakeSupabase({
      canonical_items: [product(1), product(2, 'pharmacy'), product(3)],
    });

    const catalog = await loadCanonicalCatalog(sb, 'other');

    expect(catalog.map((c) => c.canonical_name)).toEqual(['Product 1', 'Product 3']);
  });

  it('fails with the product-list message and keeps the database error as its cause', async () => {
    const { sb } = fakeSupabase({ canonical_items: [] }, { failTable: 'canonical_items' });

    const failure = await loadCanonicalCatalog(sb, 'other').catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe(CATALOG_READ_FAILED);
    expect(((failure as Error).cause as Error).message).toBe('canonical_items unavailable');
  });
});
