/**
 * "Commonly stocked, not found" — the onboarding gap chips.
 *
 * Staples come from the par coefficient library, so anything added from a chip
 * already has a coefficient and picks up a target level from the same table.
 * A staple counts as covered when every significant token of its name appears
 * in something the operator captured, so "Nitrile exam gloves" covers
 * "Exam gloves" without a fuzzy-match library.
 */

export interface StapleItem {
  itemKey: string;
  itemName: string;
}

export interface GapSuggestion {
  /** Coefficient key when the suggestion came from the library; null from AI. */
  itemKey: string | null;
  itemName: string;
  source: 'library' | 'ai';
}

/** Below this many library gaps, ask Claude what else this facility usually stocks. */
export const GAP_TOPUP_THRESHOLD = 3;

/** Words too generic to carry matching weight on their own. */
const STOPWORDS = new Set(['the', 'a', 'of', 'and', 'for', 'with']);

function tokenize(name: string): string[] {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 0 && !STOPWORDS.has(t))
    .map((t) => {
      // Handle English plurals correctly so singular and plural stem to the same token
      // Words ending in "ss" are already singular (glass, dress, etc.)
      if (t.endsWith('ss')) return t;

      // Words ending in "ches", "shes", "xes", "zes", "ses" are plurals; drop the "es"
      if (
        t.endsWith('ches') ||
        t.endsWith('shes') ||
        t.endsWith('xes') ||
        t.endsWith('zes') ||
        t.endsWith('ses')
      ) {
        return t.slice(0, -2);
      }

      // Otherwise, trailing "s" on words > 3 chars drops the "s".
      //
      // Do not raise this threshold to fix lens/lenses (see below): "bags"
      // (length 4) is real shipped coefficient data -- lib/par/coefficients.ts
      // has it four times ("Shopping bags" in grocery and hardware,
      // "Prescription bags" in pharmacy, "Grocery bags" in food bank) -- and
      // raising `> 3` to `> 4` would stop "bags" from stemming to "bag",
      // breaking every one of those matches. The accepted cost is the
      // reverse case: "lens" and "lenses" don't stem alike (dropping a
      // trailing "s" from "lens" would leave "len"), which was fine to
      // accept because "lens" appears in no coefficient list.
      if (t.length > 3 && t.endsWith('s')) {
        return t.slice(0, -1);
      }

      return t;
    });
}

export function findGaps(
  staples: readonly StapleItem[],
  capturedNames: readonly string[],
): GapSuggestion[] {
  const capturedTokenSets = capturedNames
    .map((name) => tokenize(name))
    .filter((tokens) => tokens.length > 0)
    .map((tokens) => new Set(tokens));

  return staples
    .filter((staple) => {
      const needed = tokenize(staple.itemName);
      if (needed.length === 0) return false;
      return !capturedTokenSets.some((captured) => needed.every((token) => captured.has(token)));
    })
    .map((staple) => ({
      itemKey: staple.itemKey,
      itemName: staple.itemName,
      source: 'library' as const,
    }));
}

export function needsTopUp(gaps: readonly GapSuggestion[]): boolean {
  return gaps.length < GAP_TOPUP_THRESHOLD;
}
