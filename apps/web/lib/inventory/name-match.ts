/**
 * Fuzzy match between an invoice-line description and an inventory item's
 * display name.
 *
 * The previous rule was bare bidirectional `includes()`, which let a short item
 * name (e.g. "Oil", "Ice", "Tea", a 2-3 char SKU) substring-match nearly every
 * line — "Olive Oil" and "Engine Oil" both contain "oil", "Toilet paper"
 * contains "oil" inside "toilet"-adjacent text, etc. That produced wrong single
 * matches (silent inventory/price writes on the wrong item) or false
 * "ambiguous" drops.
 *
 * This matcher is word-boundary aware and applies a length floor to the
 * substring direction, so only confident matches pass.
 */

const MIN_SUBSTRING_LEN = 4;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsWholeWord(haystack: string, needle: string): boolean {
  return new RegExp(`\\b${escapeRegExp(needle)}\\b`).test(haystack);
}

/**
 * True if a lowercased line description and a lowercased item name refer to the
 * same product. Pass both already lowercased.
 */
export function lineNameMatches(descLc: string, itemNameLc: string): boolean {
  if (!descLc || !itemNameLc) return false;
  if (descLc === itemNameLc) return true;
  // Item name contains the description ("bandages" line → "bandages 4x4" item).
  if (descLc.length >= MIN_SUBSTRING_LEN && containsWholeWord(itemNameLc, descLc)) return true;
  // Description contains the item name ("bandages 4x4" line → "bandages" item).
  if (itemNameLc.length >= MIN_SUBSTRING_LEN && containsWholeWord(descLc, itemNameLc)) return true;
  return false;
}
