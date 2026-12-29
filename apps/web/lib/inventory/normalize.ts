/**
 * Conservative English plural → singular for catalog/item names. Applied
 * symmetrically to inputs AND candidates so any imperfection can only cause an
 * *ambiguous* match (callers reject those), never a silent wrong one.
 *
 * Also the singular source for `pluralizeUnit` (lib/inventory/units.ts), which
 * must undo a user-typed plural before adding its own suffix. Matching is
 * case-insensitive so callers that don't pre-lowercase keep their casing;
 * normalizeItemName lowercases first, so this is a no-op there.
 */
export function singularize(word: string): string {
  if (word.length <= 3) return word; // leave short words alone (gas, bus, ...)
  if (/[^aeiou]ies$/i.test(word)) return `${word.slice(0, -3)}y`; // batteries -> battery
  if (/(ses|xes|zes|ches|shes)$/i.test(word)) return word.slice(0, -2); // boxes->box, brushes->brush
  if (/(ss|us|is)$/i.test(word)) return word; // floss / status / basis are not plurals
  if (/s$/i.test(word)) return word.slice(0, -1); // razors -> razor, socks -> sock
  return word;
}

/**
 * Store-brand / warehouse-club qualifiers that get appended to an otherwise
 * identical product name and split it into duplicate SKUs (e.g. "Animal Cookies"
 * vs "Animal Cookies (member's Mark)"). Curated and deliberately small — only
 * unambiguous house brands belong here, and they are only stripped when they
 * appear as a *delimited* suffix (parenthetical or after a dash), never when the
 * word is part of the product name. Multi-word phrases must precede the brands
 * they extend ("kirkland signature" before "kirkland") so the longest match wins.
 * Apostrophes are already removed before this list is consulted.
 */
const STORE_BRANDS = [
  'kirkland signature',
  'kirkland',
  'members mark',
  'sams choice',
  'great value',
  'good and gather',
  'up and up',
  'market pantry',
  'signature select',
  'simple truth',
  'equate',
] as const;

/**
 * Remove a curated store brand when it appears as a delimited qualifier:
 * inside parentheses/brackets `(members mark)` or as a trailing dash/comma
 * suffix `- members mark`. A bare, undelimited occurrence is left intact so a
 * brand that is genuinely part of the name is never dropped (the conservative
 * choice — at worst we under-merge, never over-merge distinct products).
 */
function stripStoreBrands(s: string): string {
  let out = s;
  for (const brand of STORE_BRANDS) {
    const phrase = brand.replace(/ /g, '\\s+'); // tolerate collapsed/extra spaces
    out = out
      .replace(new RegExp(`[([{]\\s*${phrase}\\s*[)\\]}]`, 'g'), ' ')
      .replace(new RegExp(`\\s*[-–—,]\\s*${phrase}\\s*$`, 'g'), ' ');
  }
  return out;
}

/**
 * Normalize a name for matching. The single normalization source for inventory
 * name matching (search, canonical dedup, and future adopters). Steps, in order:
 *
 *  1. Lowercase; unify ampersands ("&" → "and") and drop apostrophes so
 *     possessives and house brands compare consistently ("member's" → "members").
 *  2. Strip curated store-brand qualifiers when they appear as a delimited
 *     suffix, so "Animal Cookies (member's Mark)" collapses onto "Animal Cookies".
 *  3. Reduce every remaining run of punctuation/whitespace to a single space, so
 *     the SAME descriptor written different ways collapses
 *     ("Toothpaste - Mint" == "Toothpaste (Mint)" == "Toothpaste Mint") while
 *     DIFFERENT descriptors stay distinct ("(purple)" != "(pink)") — this stays
 *     deterministic and never does fuzzy/edit-distance matching (see PM-174).
 *  4. Singularize the trailing plural head noun (covers "adjective noun(s)"
 *     names like "disposable razors" -> "disposable razor").
 */
export function normalizeItemName(name: string): string {
  const cleaned = stripStoreBrands(name.toLowerCase().replace(/&/g, ' and ').replace(/['’`]/g, ''))
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  return singularize(cleaned);
}
