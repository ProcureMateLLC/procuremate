/**
 * PM-412: canonical display-name normalization for scanned/typed product names.
 *
 * The photo-scan model names the same product a different way almost every
 * time ("100 ct" / "box of 100" / "100-count", "Size M" / "Med" / "Medium",
 * hedged "X or Y" names, casing and word-order drift). Nothing upstream of
 * canonical matching settled that drift, so every phrasing became its own
 * inventory row. This module is the single pure place that settles it.
 *
 * What it does — phrasing only, never identity:
 *   1. Collapses casing / whitespace / punctuation drift into Title Case
 *      (mixed-case brand tokens like "iTero" / "AllSmiles" are preserved).
 *   2. Normalizes count tokens ("100 ct", "100-count", "box of 100" → "100ct")
 *      and size tokens ("Size M", "Med" → "Medium"), then emits them in a
 *      fixed slot at the end of the name: core → Size → Count.
 *   3. Strips packaging filler ("box of", "pack of") ONLY when it carries a
 *      count — a bare "box" may be part of the product's identity.
 *   4. Cuts a hedged "X or Y" name down to its first alternative (hedging
 *      belongs in confidence, not in the name — PM-412).
 *   5. Settles a small curated synonym list ("examination" → "exam").
 *
 * What it must NEVER do: collapse across a real size / count / variant
 * difference. Medium ≠ Large, 100ct ≠ 300ct, sized ≠ unsized, latex ≠
 * nitrile, purple ≠ pink. Bare numbers ("2x2", "200mg", "55") are left
 * untouched — a count is only recognized when the label says it's a count.
 *
 * Mirrors the conservative stance of `normalize.ts` / `similar-product.ts`:
 * at worst we under-merge and leave a stray duplicate; we never over-merge
 * and corrupt counts.
 */

/** Standalone size words that unambiguously mean a garment/glove size. */
const SIZE_WORDS: Record<string, string> = {
  xxs: 'XXS',
  xs: 'XS',
  small: 'Small',
  med: 'Medium',
  medium: 'Medium',
  large: 'Large',
  xl: 'XL',
  xxl: 'XXL',
};

/**
 * Size letters accepted ONLY directly after a "size" marker ("Size M"). Bare
 * single letters are never treated as sizes — "L-Theanine" must not become
 * "Theanine Large".
 */
const SIZE_AFTER_MARKER: Record<string, string> = {
  ...SIZE_WORDS,
  s: 'Small',
  sm: 'Small',
  m: 'Medium',
  l: 'Large',
};

/** Count units a number can pair with: "100 ct", "100 count", "100 pcs". */
const COUNT_UNITS = new Set(['ct', 'count', 'counts', 'pc', 'pcs', 'piece', 'pieces', 'pk']);

/** Packaging fillers that carry a count in "box of 100" phrasings. */
const PACK_FILLERS = new Set(['box', 'pack', 'case', 'bag', 'pkg', 'package']);

/**
 * Curated synonym pairs the model alternates between for the SAME product.
 * Deliberately tiny — only pairs measured drifting in the PM-412 sample
 * belong here; anything that could distinguish two real products does not.
 */
const SYNONYMS: Record<string, string> = {
  examination: 'exam',
  disinfecting: 'disinfectant',
};

/** Title-case a lowercase word ("gloves" → "Gloves", "100ct" stays "100ct"). */
function titleWord(w: string): string {
  return w.length > 0 ? w[0]!.toUpperCase() + w.slice(1) : w;
}

/**
 * Present a core token for display: genuinely mixed-case tokens (a brand or
 * model like "AllSmiles" / "iTero") keep their casing; everything else —
 * lowercase, UPPERCASE, or Capitalized — is re-title-cased so casing drift
 * ("gloves" / "GLOVES" / "Gloves") collapses.
 */
function presentToken(original: string): string {
  if (/[a-z]/.test(original) && /[A-Z]/.test(original.slice(1))) return original;
  return titleWord(original.toLowerCase());
}

/**
 * Normalize a free-text product name into its canonical display form:
 * core words (original order) → Size → Count, Title Case throughout.
 * Pure and deterministic; safe to run before catalog matching AND as the
 * tidy name for a newly created canonical.
 */
export function normalizeProductName(raw: string): string {
  // Collapse whitespace before the hedge expression: retrying \s+ at every
  // offset of an unbounded whitespace run otherwise takes quadratic time.
  const trimmed = raw.replace(/\s+/g, ' ').trim();
  if (!trimmed) return '';

  // A hedged "X or Y" is not a name — keep the first alternative only.
  const hedgeCut = trimmed.split(/\s+or\s+/i)[0]!.trim() || trimmed;

  // Punctuation → spaces so "Self-Sealing" / "(Self Sealing)" / ", Self Sealing"
  // tokenize identically. Digit-bearing tokens ("2x2", "200mg") survive intact.
  const cleaned = hedgeCut
    .replace(/[,;:()[\]{}/\\|–—-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';

  const tokens = cleaned.split(' ');
  const lower = tokens.map((t) => t.toLowerCase());

  let size: string | null = null;
  let count: string | null = null;
  const core: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const t = lower[i]!;
    const next = i + 1 < tokens.length ? lower[i + 1]! : null;

    // "size M" / "size medium" — marker + letter or word.
    if (t === 'size' && next && SIZE_AFTER_MARKER[next]) {
      size ??= SIZE_AFTER_MARKER[next];
      i += 1;
      continue;
    }
    // "extra large" / "extra small".
    if (t === 'extra' && (next === 'large' || next === 'small')) {
      size ??= next === 'large' ? 'XL' : 'XS';
      i += 1;
      continue;
    }
    // Standalone unambiguous size word ("medium", "med", "xl").
    if (SIZE_WORDS[t]) {
      size ??= SIZE_WORDS[t];
      continue;
    }
    // Fused count token: "100ct", "100count", "100pcs".
    const fused = /^(\d+)(?:ct|counts?|pcs?|pieces?|pk)$/.exec(t);
    if (fused) {
      count ??= `${fused[1]}ct`;
      continue;
    }
    // Number + count unit pair: "100 ct", "100 count".
    if (/^\d+$/.test(t) && next && COUNT_UNITS.has(next)) {
      count ??= `${t}ct`;
      i += 1;
      continue;
    }
    // Filler + count: "box of 100" — drop the filler, keep the count.
    if (
      PACK_FILLERS.has(t) &&
      next === 'of' &&
      i + 2 < tokens.length &&
      /^\d+$/.test(lower[i + 2]!)
    ) {
      count ??= `${lower[i + 2]}ct`;
      i += 2;
      continue;
    }

    const canon = SYNONYMS[t];
    core.push(canon ? titleWord(canon) : presentToken(tokens[i]!));
  }

  return [...core, size, count].filter((p): p is string => p !== null).join(' ');
}
