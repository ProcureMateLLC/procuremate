import type { createClient } from '@/lib/supabase/server';
import { isFullyContained } from '@/lib/inventory/name-tokens';
import { normalizeItemName } from '@/lib/inventory/normalize';

/**
 * Shared catalog matching for manual vision scans. Returns the single
 * best fuzzy match for a detected product name, or null when it's too weak to
 * suggest. A failed lookup never throws — a missing suggestion must never fail
 * the scan it decorates.
 */

export interface CatalogSuggestion {
  id: string;
  name: string;
  score: number;
  /** How the match was made: an exact product-code hit, a learned org alias
   *  (PM-411 — a wording a reviewer already mapped to a product), or a fuzzy
   *  name match. */
  via: 'code' | 'alias' | 'name';
}

// Surface a suggestion only when it's at least this similar — below it the guess
// is noise; the UI just shows the detected name for the user to map.
const SUGGEST_MIN_SCORE = 0.3;

// Global product-identifier types safe to AUTO-MATCH on (vendor_sku excluded — it
// isn't a universal product id). Mirrors item_identifiers.identifier_type.
const GLOBAL_CODE_TYPES = ['upc', 'gtin', 'ean', 'ndc', 'mpn'] as const;

interface FuzzyHit {
  id: string;
  display_name: string;
  score: number;
}

/**
 * Best catalog match for a detected product: an exact product-CODE hit first
 * (UPC/GTIN/NDC → the org's item carrying that canonical), then a fuzzy NAME
 * match. Returns null when nothing's confident enough. A failed lookup never
 * throws — a missing suggestion must never fail the scan it decorates.
 *
 * `roomId` narrows the answer to stock that actually sits in one room. Both
 * lookups above are org-wide, which is right when the caller only wants to name
 * a product, and wrong when the caller is about to COUNT a shelf: the same
 * product in three rooms is three rows, and a count written against the wrong
 * one is a silent inventory error. Passing a room re-resolves the match to that
 * room's row for the same product, and yields null when the product is not
 * stocked there — an honest "we cannot place this" the review UI already knows
 * how to show, rather than a suggestion that would be rejected on commit.
 */
export async function topCatalogMatch(
  supabase: Awaited<ReturnType<typeof createClient>>,
  orgId: string,
  name: string,
  codes: string[] = [],
  roomId?: string,
): Promise<CatalogSuggestion | null> {
  const match =
    (await codeMatch(supabase, orgId, codes)) ??
    (await aliasMatch(supabase, orgId, name)) ??
    (await nameMatch(supabase, orgId, name));
  if (!match || roomId === undefined) return match;
  return inRoom(supabase, orgId, match, roomId);
}

// The score match_inventory_item awards an exact-vocabulary hit — an alias IS
// the org's vocabulary, taught by a reviewer, so the suggestion carries the
// same weight here.
const ALIAS_SCORE = 0.95;

/**
 * PM-411: a wording a reviewer already mapped to a product (org_item_aliases,
 * written by camera-review approval) resolves photo scans too — teach it once
 * in either surface and both know it. Same unambiguity rule as codeMatch: the
 * alias names a canonical, and only exactly one live org item for it counts.
 */
async function aliasMatch(
  supabase: Awaited<ReturnType<typeof createClient>>,
  orgId: string,
  name: string,
): Promise<CatalogSuggestion | null> {
  const q = name.trim();
  if (!q) return null;
  try {
    // Case-insensitive exact match; % and _ escaped so a detected name can't
    // act as a pattern against the unique lower(alias) key.
    const pattern = q.replace(/[\\%_]/g, (c) => `\\${c}`);
    const { data: aliasRows, error: aliasErr } = await supabase
      .from('org_item_aliases')
      .select('canonical_item_id')
      .eq('organization_id', orgId)
      .ilike('alias', pattern);
    if (aliasErr) return null;
    const canonicalIds = [...new Set((aliasRows ?? []).map((r) => r.canonical_item_id))];
    if (canonicalIds.length !== 1) return null; // none, or conflicting lessons

    const { data: items, error: itErr } = await supabase
      .from('inventory_items')
      .select('id, display_name')
      .eq('organization_id', orgId)
      .in('canonical_item_id', canonicalIds)
      .is('removed_at', null);
    if (itErr) return null;
    const rows = items ?? [];
    if (rows.length !== 1) return null; // ambiguous → let name matching decide
    return { id: rows[0]!.id, name: rows[0]!.display_name, score: ALIAS_SCORE, via: 'alias' };
  } catch {
    return null; // a failed suggestion must never fail the scan it decorates
  }
}

/**
 * The row for the matched product that lives in `roomId`. Rows for one product
 * are joined by `canonical_item_id`; a row without one is unique to its room, so
 * it only matches when it IS the room's row.
 */
async function inRoom(
  supabase: Awaited<ReturnType<typeof createClient>>,
  orgId: string,
  match: CatalogSuggestion,
  roomId: string,
): Promise<CatalogSuggestion | null> {
  try {
    const { data: matched, error: matchedErr } = await supabase
      .from('inventory_items')
      .select('canonical_item_id, room_id')
      .eq('id', match.id)
      .eq('organization_id', orgId)
      .maybeSingle();
    if (matchedErr || !matched) return null;
    if (matched.room_id === roomId) return match;
    if (matched.canonical_item_id === null) return null;

    const { data: sibling, error: siblingErr } = await supabase
      .from('inventory_items')
      .select('id, display_name')
      .eq('organization_id', orgId)
      .eq('canonical_item_id', matched.canonical_item_id)
      .eq('room_id', roomId)
      .is('removed_at', null)
      .maybeSingle();
    if (siblingErr || !sibling) return null;
    return { ...match, id: sibling.id, name: sibling.display_name };
  } catch {
    return null; // a failed suggestion must never fail the scan it decorates
  }
}

/**
 * Exact match by a visible product code. item_identifiers maps a global code →
 * canonical_item_id; we then resolve the org's single inventory item for that
 * canonical. Only an UNAMBIGUOUS (exactly one) org item counts — anything else
 * falls back to name matching. RLS scopes both reads to the caller's org.
 */
async function codeMatch(
  supabase: Awaited<ReturnType<typeof createClient>>,
  orgId: string,
  codes: string[],
): Promise<CatalogSuggestion | null> {
  if (codes.length === 0) return null;
  try {
    const { data: idRows, error: idErr } = await supabase
      .from('item_identifiers')
      .select('canonical_item_id, identifier_value, organization_id')
      .or(`organization_id.eq.${orgId},and(organization_id.is.null,is_curated.eq.true)`)
      .in('identifier_value', codes)
      .in('identifier_type', [...GLOBAL_CODE_TYPES]);
    if (idErr) return null;
    const scopedCodes = new Set(
      (idRows ?? []).filter((r) => r.organization_id === orgId).map((r) => r.identifier_value),
    );
    const canonicalIds = [
      ...new Set(
        (idRows ?? [])
          .filter((r) => r.organization_id === orgId || !scopedCodes.has(r.identifier_value))
          .map((r) => r.canonical_item_id),
      ),
    ];
    if (canonicalIds.length === 0) return null;

    const { data: items, error: itErr } = await supabase
      .from('inventory_items')
      .select('id, display_name')
      .eq('organization_id', orgId)
      .in('canonical_item_id', canonicalIds)
      .is('removed_at', null);
    if (itErr) return null;
    const rows = items ?? [];
    if (rows.length !== 1) return null; // none, or ambiguous → let name matching decide
    return { id: rows[0]!.id, name: rows[0]!.display_name, score: 1, via: 'code' };
  } catch {
    return null; // a failed suggestion must never fail the scan it decorates
  }
}

// A catalog name found whole inside the scanned name is strong evidence, but not
// as strong as a code or a wording a human already taught us — so it sits just
// below ALIAS_SCORE and comfortably above the fuzzy scores it outranks.
const CONTAINMENT_SCORE = 0.9;

// Enough candidates for the containment pass to have something to re-rank.
// Trigram alone ranks "Exam Gloves" poorly against "Nitrile Exam Gloves Medium
// 100ct" — the whole problem this tier exists to fix — so the right answer is
// often not the top fuzzy hit, only somewhere in its neighbourhood.
const CANDIDATE_LIMIT = 10;

/**
 * Best name match: containment first, then trigram.
 *
 * Scans return vendor wording ("Powder Free Nitrile Examination Gloves") while
 * the catalog holds a short generic name ("gloves_box"). Those share no exact
 * form and score poorly on trigram similarity, which is why almost nothing used
 * to match strongly. Scoring the 115-image labelled set put the cost at ~35
 * points: 7.6% of labelled products recovered by exact-token matching against
 * 42.4% once a catalog name merely had to appear *inside* the scanned one.
 *
 * Containment only re-ranks what the fuzzy search returned, so it can promote a
 * right answer that was ranked badly but cannot conjure one that was never a
 * candidate. Ambiguity falls through rather than guessing: two catalog items
 * both contained in one scanned name is exactly the "Gloves M / Gloves L" case,
 * where picking either is worse than picking neither.
 */
async function nameMatch(
  supabase: Awaited<ReturnType<typeof createClient>>,
  orgId: string,
  name: string,
): Promise<CatalogSuggestion | null> {
  const q = name.trim();
  if (!q) return null;
  const { data, error } = await supabase.rpc('search_inventory_fuzzy', {
    p_org: orgId,
    p_query: normalizeItemName(q),
    p_limit: CANDIDATE_LIMIT,
  });
  if (error) return null;
  const hits = (data as FuzzyHit[] | null) ?? [];

  const contained = hits.filter((hit) => isFullyContained(q, hit.display_name));
  if (contained.length === 1) {
    const hit = contained[0]!;
    return { id: hit.id, name: hit.display_name, score: CONTAINMENT_SCORE, via: 'name' };
  }

  const top = hits[0];
  if (!top || top.score < SUGGEST_MIN_SCORE) return null;
  return { id: top.id, name: top.display_name, score: top.score, via: 'name' };
}
