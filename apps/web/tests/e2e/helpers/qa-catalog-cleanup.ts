/**
 * The shared-catalog side of a QA spec's cleanup. Every item a spec creates is
 * made on a `canonical_items` row of its own (`ensureQaItem` inserts one, and
 * the add-stock flows create one through the real resolver), and that catalog
 * is shared by every workspace in the vertical. Deleting only the items left
 * the rows behind, about 110 a day, until the `other` catalog passed the 1000
 * rows a read returns.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

/** The QA org's vertical, where its catalog rows live. */
export const QA_VERTICAL = 'other';

export interface QaCatalogRow {
  id: string;
  canonical_name: string;
  vertical: string;
}

/**
 * The catalog rows a spec's cleanup may delete: in the QA org's vertical,
 * named exactly one of the spec's per-run names (in any case, since the add
 * path title-cases names), and used by no inventory row anywhere. Anything
 * else may be a product a real workspace stocks.
 */
export function disposableQaCatalogIds(
  rows: readonly QaCatalogRow[],
  names: readonly string[],
  inUse: ReadonlySet<string>,
): string[] {
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  return rows
    .filter((row) => row.vertical === QA_VERTICAL)
    .filter((row) => wanted.has(row.canonical_name.toLowerCase()))
    .filter((row) => !inUse.has(row.id))
    .map((row) => row.id);
}

/**
 * Delete the catalog rows a spec's items were made on, once the items are
 * gone. Best effort like the rest of a spec's cleanup, which must still go on
 * to its rooms, cameras and threads: a failure is reported, never thrown.
 */
export async function deleteQaCatalogRows(
  sb: SupabaseClient,
  canonicalIds: readonly string[],
  names: readonly string[],
): Promise<void> {
  const ids = [...new Set(canonicalIds)];
  if (ids.length === 0) return;
  const [rows, used] = await Promise.all([
    sb.from('canonical_items').select('id, canonical_name, vertical').in('id', ids),
    sb.from('inventory_items').select('canonical_item_id').in('canonical_item_id', ids),
  ]);
  const readError = rows.error ?? used.error;
  if (readError) {
    console.warn(`QA cleanup kept ${ids.length} catalog rows: ${readError.message}`);
    return;
  }
  const inUse = new Set(
    ((used.data ?? []) as { canonical_item_id: string }[]).map((row) => row.canonical_item_id),
  );
  const disposable = disposableQaCatalogIds((rows.data ?? []) as QaCatalogRow[], names, inUse);
  if (disposable.length === 0) return;
  const { error } = await sb.from('canonical_items').delete().in('id', disposable);
  if (error) {
    console.warn(`QA cleanup kept ${disposable.length} catalog rows: ${error.message}`);
  }
}
