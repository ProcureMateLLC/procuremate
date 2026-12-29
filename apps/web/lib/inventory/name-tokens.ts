import { normalizeItemName, singularize } from '@/lib/inventory/normalize';

/**
 * Token-level name matching for vision scans (PM-441).
 *
 * The measured problem: a scan returns vendor wording and the catalog holds a
 * short generic name. "Nitrile Exam Gloves Medium 100ct" and "Exam Gloves" are
 * the same product, but they share no exact form and trigram similarity between
 * them lands nowhere near a confident match. Scoring the same 115-image labelled
 * set two ways put the cost of that gap at **38 points**: 9.4% recall when a
 * prediction had to echo the catalog's own wording, 47.0% once wording was
 * allowed to differ.
 *
 * What closes most of that gap is containment, not synonyms: the catalog name's
 * words nearly always appear *inside* the longer scanned name. This module is
 * the normalization that makes that comparison work, kept pure and separate from
 * the queries in `catalog-match.ts`.
 *
 * Deliberately NOT a synonym dictionary. Hand-mapping "nitrile" onto "gloves"
 * scores well on a 28-class test set and does not survive contact with a real
 * multi-thousand-SKU catalog. Containment needs no vocabulary and cannot invent
 * a relationship that is not written in the name.
 */

/**
 * Words that describe packaging or size rather than identity. They are the noise
 * that keeps a scanned name from containing a catalog name, and dropping them is
 * safe in one direction only: they are removed from BOTH sides before comparing,
 * so a genuine "box" in a catalog name cannot make it match a loose item.
 *
 * Kept small and boring on purpose. Anything that could distinguish two real
 * products (colour, flavour, strength) must never appear here.
 */
const PACKAGING_WORDS = new Set([
  'box',
  'boxes',
  'pack',
  'package',
  'packet',
  'case',
  'carton',
  'bag',
  'bottle',
  'jar',
  'tube',
  'roll',
  'sleeve',
  'stack',
  'refill',
  'count',
  'ct',
  'pc',
  'pcs',
  'piece',
  'each',
  'unit',
]);

const SIZE_WORDS = new Set([
  'small',
  'medium',
  'large',
  'xl',
  'xxl',
  'xs',
  'mini',
  'jumbo',
  'regular',
]);

/** `100ct`, `2x2`, `16.9oz`, `500ml`, or a bare `100` — quantity, not identity. */
const MEASURE = /^\d+(\.\d+)?(x\d+(\.\d+)?)?(ct|pk|oz|ml|l|g|kg|mg|mm|cm|in|")?$/;

/** Joining words that survive normalization but carry no identity. */
const STOPWORDS = new Set(['of', 'the', 'and', 'with', 'for', 'in', 'a', 'to']);

/**
 * The words that carry a product's identity, normalized for comparison.
 *
 * `normalizeItemName` handles lowercasing, store brands and punctuation but only
 * singularizes the trailing word, which is not enough here: "gloves box" and
 * "glove boxes" have to reduce to the same tokens whichever way round they were
 * written. So every token is singularized individually.
 */
export function identityTokens(name: string): string[] {
  const normalized = normalizeItemName(name);
  if (!normalized) return [];
  const tokens: string[] = [];
  for (const raw of normalized.split(' ')) {
    if (!raw) continue;
    if (MEASURE.test(raw)) continue;
    if (STOPWORDS.has(raw)) continue;
    const token = singularize(raw);
    if (PACKAGING_WORDS.has(token) || PACKAGING_WORDS.has(raw)) continue;
    if (SIZE_WORDS.has(token)) continue;
    tokens.push(token);
  }
  return tokens;
}

/**
 * How completely `candidate`'s identity is present in `scanned`, or null when
 * the comparison is not meaningful.
 *
 * Containment is asymmetric on purpose. The scanned name is the longer, richer
 * one ("AllSmiles Premium Cotton Rolls"); the catalog name is the short one
 * ("Cotton Rolls"). Asking whether the catalog's words appear in the scan is the
 * question that matches; the reverse would demand the catalog carry the vendor's
 * adjectives.
 *
 * Returns 1 for full containment, a fraction for partial, and null when either
 * side has no identity words left — a name made entirely of packaging words
 * carries no evidence and must not score at all.
 */
export function containment(scanned: string, candidate: string): number | null {
  const candidateTokens = identityTokens(candidate);
  const scannedTokens = new Set(identityTokens(scanned));
  if (candidateTokens.length === 0 || scannedTokens.size === 0) return null;
  let present = 0;
  for (const token of candidateTokens) {
    if (scannedTokens.has(token)) present += 1;
  }
  return present / candidateTokens.length;
}

/**
 * True when every identity word of the catalog name appears in the scanned name.
 *
 * This is the tier worth acting on. Partial containment is a suggestion at best:
 * "Exam Gloves" is fully inside "Nitrile Exam Gloves Medium 100ct", but
 * "Needle Tip Box" is only two-thirds inside "Dental Needles" and those are
 * different products.
 */
export function isFullyContained(scanned: string, candidate: string): boolean {
  return containment(scanned, candidate) === 1;
}
