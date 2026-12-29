/**
 * PM-253: validate a user-picked merge pair and derive the canonical ids the
 * merge_inventory_skus RPC operates on. Pure — the route loads the two rows
 * (RLS-scoped, so a foreign or missing item arrives as null) and maps the
 * failure reason straight into a 422.
 */
export interface MergePairItem {
  id: string;
  canonicalItemId: string | null;
}

export type MergePairResult =
  | { ok: true; loserCanonicalId: string; survivorCanonicalId: string }
  | { ok: false; reason: string };

export function validateMergePair(
  loser: MergePairItem | null,
  survivor: MergePairItem | null,
): MergePairResult {
  if (!loser || !survivor) return { ok: false, reason: 'Item not found.' };
  if (loser.id === survivor.id) return { ok: false, reason: 'Pick two different items.' };
  if (!loser.canonicalItemId || !survivor.canonicalItemId) {
    return { ok: false, reason: 'Items that still need identifying cannot be merged.' };
  }
  if (loser.canonicalItemId === survivor.canonicalItemId) {
    return { ok: false, reason: 'These are already the same product.' };
  }
  return {
    ok: true,
    loserCanonicalId: loser.canonicalItemId,
    survivorCanonicalId: survivor.canonicalItemId,
  };
}
