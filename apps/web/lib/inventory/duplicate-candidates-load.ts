/**
 * IO shell for fuzzy duplicate detection. Reuses the existing (RLS-scoped,
 * security-invoker) search_inventory_fuzzy RPC — which returns a trigram `score`
 * the general wrapper drops — and runs the pure filter.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { normalizeItemName } from './normalize';
import {
  filterDuplicateCandidates,
  DUPLICATE_CANDIDATE_LIMIT,
  DUPLICATE_SIMILARITY_THRESHOLD,
  MERGE_TARGET_SIMILARITY_THRESHOLD,
  type ScoredItem,
} from './duplicate-candidates';

export async function findDuplicateCandidates(
  sb: SupabaseClient<Database>,
  organizationId: string,
  name: string,
  opts?: { keepExactMatches?: boolean },
): Promise<ScoredItem[]> {
  const trimmed = name.trim();
  if (!trimmed) return [];

  const { data, error } = await sb.rpc('search_inventory_fuzzy', {
    p_org: organizationId,
    p_query: normalizeItemName(trimmed),
    p_limit: 20,
  });
  if (error) throw new Error(error.message);

  let candidates: ScoredItem[] = (data ?? []).map((r) => ({
    itemId: r.id,
    displayName: r.display_name,
    roomName: r.location || null,
    score: r.score,
  }));

  // keepExactMatches doubles as "merge-picker mode" (PM-253): merge targets
  // must carry a canonical (help-me rows can only 422 downstream), and the
  // fuzzy RPC doesn't return canonical_item_id — look it up. The add-flow
  // prompt skips this round trip entirely.
  const mergeMode = opts?.keepExactMatches ?? false;
  if (mergeMode && candidates.length > 0) {
    const { data: canon, error: canonErr } = await sb
      .from('inventory_items')
      .select('id, canonical_item_id')
      .in(
        'id',
        candidates.map((c) => c.itemId),
      );
    if (canonErr) throw new Error(canonErr.message);
    const canonicalOf = new Map((canon ?? []).map((r) => [r.id, r.canonical_item_id]));
    candidates = candidates.filter((c) => canonicalOf.get(c.itemId) != null);
  }

  return filterDuplicateCandidates(
    candidates,
    trimmed,
    mergeMode ? MERGE_TARGET_SIMILARITY_THRESHOLD : DUPLICATE_SIMILARITY_THRESHOLD,
    DUPLICATE_CANDIDATE_LIMIT,
    opts,
  );
}
