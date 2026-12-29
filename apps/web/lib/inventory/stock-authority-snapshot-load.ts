import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { KEYSET_PAGE_SIZE, readAllPages } from '@/lib/supabase/read-all-pages';
import {
  stockAuthoritySnapshotSchema,
  type StockAuthoritySnapshot,
  type StockAuthoritySnapshots,
} from './stock-authority-snapshot';

/** Authenticated RLS client only; missing rows are unmanaged, failed reads are not. */
export async function loadStockAuthoritySnapshots(
  sb: SupabaseClient<Database>,
  organizationId: string,
  itemIds: readonly string[],
): Promise<StockAuthoritySnapshots> {
  const ids = [...new Set(itemIds)],
    result: StockAuthoritySnapshots = new Map();
  for (let start = 0; start < ids.length; start += 100) {
    const batch = ids.slice(start, start + 100);
    const rows = await readAllPages<StockAuthoritySnapshot>('Stock authority', async (cursor) => {
      let query = sb
        .from('stock_authority_health_v1')
        .select('*')
        .eq('organization_id', organizationId)
        .in('id', batch)
        .order('id', { ascending: true })
        .limit(KEYSET_PAGE_SIZE);
      if (cursor) query = query.gt('id', cursor);
      const { data, error } = await query;
      return {
        data: error ? null : (data?.map((row) => stockAuthoritySnapshotSchema.parse(row)) ?? null),
        error,
      };
    });
    for (const row of rows) {
      if (row.organization_id !== organizationId || !batch.includes(row.id) || result.has(row.id))
        throw new Error('Stock authority scope or receipt mismatch');
      result.set(row.id, row);
    }
  }
  return result;
}
