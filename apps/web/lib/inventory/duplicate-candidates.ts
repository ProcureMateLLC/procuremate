/**
 * Fuzzy duplicate detection (PM-174) — pure. Given trigram-scored existing items
 * and the name a user is about to add, return the ones worth suggesting as
 * "did you mean / merge with existing?". Suggest-only; the caller never auto-merges.
 */
import { normalizeItemName } from './normalize';

export interface ScoredItem {
  itemId: string;
  displayName: string;
  roomName: string | null;
  /** pg_trgm similarity of this item's display name to the input, 0..1. */
  score: number;
}

/** Similarity at/above this is a likely duplicate worth suggesting. Tunable. */
export const DUPLICATE_SIMILARITY_THRESHOLD = 0.55;
export const DUPLICATE_CANDIDATE_LIMIT = 5;
/**
 * The merge picker (PM-253) casts a wider net than the add-flow prompt: the
 * flagship merge pair is a compound-vs-spaced twin of the same product, and
 * pg_trgm scores those low — similarity('sunnyd', 'sunny d') is 0.50, under the
 * add-flow threshold (verified live on prod). The picker is a suggestion list
 * behind an explicit user action, so a few loose extras beat hiding the twin.
 */
export const MERGE_TARGET_SIMILARITY_THRESHOLD = 0.4;

export function filterDuplicateCandidates(
  candidates: ScoredItem[],
  inputName: string,
  threshold: number = DUPLICATE_SIMILARITY_THRESHOLD,
  limit: number = DUPLICATE_CANDIDATE_LIMIT,
  opts?: { keepExactMatches?: boolean },
): ScoredItem[] {
  const inputNorm = normalizeItemName(inputName);
  const keepExactMatches = opts?.keepExactMatches ?? false;
  return (
    candidates
      .filter((c) => c.score >= threshold)
      // Exact-normalized names are exact hits (handled by the canonical matcher),
      // not fuzzy duplicates — surfacing them would be noise. The merge picker
      // (PM-253) wants the opposite: a same-named row under a different
      // canonical is a prime merge target, so it opts back in via keepExactMatches.
      .filter((c) => keepExactMatches || normalizeItemName(c.displayName) !== inputNorm)
      .sort(
        (a, b) =>
          b.score - a.score ||
          a.displayName.length - b.displayName.length ||
          a.displayName.localeCompare(b.displayName),
      )
      .slice(0, limit)
  );
}
