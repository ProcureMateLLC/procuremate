/**
 * Canonical-item matching — the dedup gate before any inventory write.
 *
 * Two paths into a canonical id:
 *   1. By name (case-insensitive against `canonical_name` or any `alt_name`).
 *   2. By identifier (NDC / UPC / GTIN / EAN / MPN), looked up in the
 *      `item_identifiers` table — added in migration 0025.
 *
 * Hard limit (Build Spec): never write inventory from ambiguous input.
 * `matchCanonicals` (plural) returns every match so callers can detect the
 * 0 / 1 / 2+ cases and refuse on ambiguity.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { normalizeItemName } from './normalize';

export interface CanonicalItem {
  id: string;
  canonical_name: string;
  alt_names: string[] | null;
  category: string | null;
  unit_of_measure: string | null;
}

export type IdentifierKind = 'ndc' | 'upc' | 'gtin' | 'ean' | 'mpn';

interface SbForIdentifier {
  from: SupabaseClient['from'];
}

/** Returns every canonical that matches the name by canonical_name OR alt_name. */
export function matchCanonicals(name: string, canonicals: CanonicalItem[]): CanonicalItem[] {
  const needle = normalizeItemName(name);
  if (!needle) return [];
  return canonicals.filter(
    (c) =>
      normalizeItemName(c.canonical_name) === needle ||
      (c.alt_names ?? []).some((a) => normalizeItemName(a) === needle),
  );
}

/** Back-compat singular: first match or null. Prefer matchCanonicals when ambiguity matters. */
export function matchCanonical(name: string, canonicals: CanonicalItem[]): CanonicalItem | null {
  return matchCanonicals(name, canonicals)[0] ?? null;
}

/**
 * Resolve a global identifier to a canonical_item_id. Global IDs
 * (ndc/upc/gtin/ean/mpn) live in `item_identifiers` with `organization_id`
 * null; org-specific overrides may exist with the org id set.
 */
export async function resolveCanonicalByIdentifier(
  sb: SbForIdentifier,
  orgId: string,
  kind: IdentifierKind,
  value: string,
): Promise<string | null> {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const { data, error } = await sb
    .from('item_identifiers')
    .select('canonical_item_id')
    .eq('identifier_type', kind)
    .eq('identifier_value', trimmed)
    .or(`organization_id.eq.${orgId},and(organization_id.is.null,is_curated.eq.true)`)
    .order('organization_id', { ascending: true, nullsFirst: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data?.canonical_item_id ?? null;
}
