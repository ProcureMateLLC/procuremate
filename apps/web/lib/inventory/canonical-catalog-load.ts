/**
 * A vertical's whole product catalog, for matching typed, scanned and invoiced
 * names to products. The catalog is shared by every workspace in the vertical,
 * so it outgrows PostgREST's 1000-row response cap, which drops the rest
 * without an error: an unpaged read matched names against an arbitrary 1000
 * products and could miss a workspace's own. Every whole-catalog read goes
 * through here.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { KEYSET_PAGE_SIZE, readAllPages } from '@/lib/supabase/read-all-pages';
import type { CanonicalItem } from './match-canonical';

interface Sb {
  from: SupabaseClient['from'];
}

/** User-safe, so a caller may show it as is; the database error rides as its cause. */
export const CATALOG_READ_FAILED = 'Could not read the product list — please try again.';

export async function loadCanonicalCatalog(sb: Sb, vertical: string): Promise<CanonicalItem[]> {
  try {
    return await readAllPages<CanonicalItem>('Product catalog', (cursor) => {
      let query = sb
        .from('canonical_items')
        .select('id, canonical_name, alt_names, category, unit_of_measure')
        .eq('vertical', vertical)
        .order('id', { ascending: true })
        .limit(KEYSET_PAGE_SIZE);
      if (cursor) query = query.gt('id', cursor);
      return query;
    });
  } catch (error) {
    throw new Error(CATALOG_READ_FAILED, { cause: error });
  }
}
