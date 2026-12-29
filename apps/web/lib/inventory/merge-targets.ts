import type { ScoredItem } from './duplicate-candidates';

/**
 * PM-253: shape duplicate-check candidates into merge-target options. Drops the
 * source row (and its aggregate members) and collapses same-name rows from
 * different rooms — the merge is product-level, so any row of a product stands
 * for the whole product (the server derives the canonical). Input order is
 * preserved (duplicate-check sorts by score), so the first of a name wins.
 */
export interface MergeTarget {
  itemId: string;
  displayName: string;
  roomName: string | null;
}

export function filterMergeTargets(
  candidates: ScoredItem[],
  excludeIds: ReadonlySet<string>,
): MergeTarget[] {
  const seenNames = new Set<string>();
  const out: MergeTarget[] = [];
  for (const c of candidates) {
    if (excludeIds.has(c.itemId)) continue;
    const nameKey = c.displayName.trim().toLowerCase();
    if (seenNames.has(nameKey)) continue;
    seenNames.add(nameKey);
    out.push({ itemId: c.itemId, displayName: c.displayName, roomName: c.roomName });
  }
  return out;
}
