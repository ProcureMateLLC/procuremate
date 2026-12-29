/**
 * Near-duplicate detection for inventory names, used ONLY at add time to fold a
 * re-add onto the product the user already has ("Mountain Dew" typed again lands
 * on the same row instead of a second one). It is deliberately more forgiving
 * than `normalizeItemName`'s exact match, but stays conservative so it can never
 * merge two genuinely different products — over-merging corrupts counts, which
 * is worse than an occasional stray duplicate (PM-174's rationale).
 *
 * Two guards keep it safe:
 *   1. Any token carrying a digit (size / dose / percent / pack / count) must
 *      match EXACTLY, so "Milk 1%" ≠ "Milk 2%", "Water 500ml" ≠ "Water 750ml",
 *      "Ibuprofen 200mg" ≠ "400mg" always stay apart — the "clearly distinct"
 *      line the field asked us to hold.
 *   2. Beyond exact normalization, it only merges on a SINGLE character edit
 *      (typo / transposition / an added space), and only for names long enough
 *      that one edit is unambiguous — short words like "sock" vs "sack" are left
 *      distinct. Added descriptor words ("… Soda", "… Cola") change more than one
 *      character, so distinct flavors/variants are never collapsed.
 *
 * Search and the ambiguity-rejecting `matchCanonicals` keep using exact matching;
 * this fuzziness lives only on the add/resolve path.
 */

import type { CanonicalItem } from './match-canonical';
import { normalizeItemName } from './normalize';

/** Damerau–Levenshtein (adjacent transposition = one edit). Names are short, so O(n·m) is fine. */
function editDistance(a: string, b: string): number {
  const al = a.length;
  const bl = b.length;
  if (al === 0) return bl;
  if (bl === 0) return al;
  const d: number[][] = Array.from({ length: al + 1 }, () => new Array<number>(bl + 1).fill(0));
  for (let i = 0; i <= al; i++) d[i]![0] = i;
  for (let j = 0; j <= bl; j++) d[0]![j] = j;
  for (let i = 1; i <= al; i++) {
    for (let j = 1; j <= bl; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
      }
    }
  }
  return d[al]![bl]!;
}

/** The digit-bearing tokens of a normalized name, as a stable key for exact comparison. */
function distinguishingKey(normalized: string): string {
  return normalized
    .split(' ')
    .filter((t) => /\d/.test(t))
    .sort()
    .join('|');
}

/**
 * A typo only counts inside a word this long or longer, so short size/grade
 * tokens stay meaningful: "AA" vs "AAA" batteries, "S" vs "M", "2" vs "3" are
 * never a "typo" of one another.
 */
const MIN_TYPO_TOKEN_LENGTH = 5;

/**
 * True when two free-text names almost certainly mean the same product: exact
 * after normalization, or the same words with exactly ONE substantial word a
 * single character apart. See the file header for the guarantees.
 *
 * Word-aligned rather than whole-string so it can't fold a re-graded product
 * onto another by inserting one letter into a short token ("AA"→"AAA"), and a
 * different word count (an added descriptor / flavor) is always treated as
 * distinct ("Mountain Dew" ≠ "Mountain Dew Soda").
 */
export function looksLikeSameProduct(a: string, b: string): boolean {
  const na = normalizeItemName(a);
  const nb = normalizeItemName(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (distinguishingKey(na) !== distinguishingKey(nb)) return false;

  const ta = na.split(' ');
  const tb = nb.split(' ');
  if (ta.length !== tb.length) return false;

  let typos = 0;
  for (let i = 0; i < ta.length; i++) {
    const x = ta[i]!;
    const y = tb[i]!;
    if (x === y) continue;
    typos += 1;
    if (typos > 1) return false; // two changed words → a different product
    if (x.length < MIN_TYPO_TOKEN_LENGTH || y.length < MIN_TYPO_TOKEN_LENGTH) return false;
    if (editDistance(x, y) !== 1) return false;
  }
  return typos === 1;
}

/**
 * First catalog entry that `looksLikeSameProduct` as `name`, matching against the
 * canonical name and every alt name. Returns null when nothing is close enough,
 * so the caller creates a fresh canonical.
 */
export function findSimilarCanonical(
  name: string,
  canonicals: CanonicalItem[],
): CanonicalItem | null {
  for (const c of canonicals) {
    if (looksLikeSameProduct(name, c.canonical_name)) return c;
    for (const alt of c.alt_names ?? []) {
      if (looksLikeSameProduct(name, alt)) return c;
    }
  }
  return null;
}
