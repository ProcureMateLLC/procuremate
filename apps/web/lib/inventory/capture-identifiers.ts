import { canonicalCodes } from '@/lib/vision/normalize';

/**
 * Silent barcode capture (PM-418) — the pure half.
 *
 * Product codes are the only reliable product identity, but until now nothing
 * ever WROTE `item_identifiers`: catalog matching, the buy agent, and pricing
 * all read a table only migration backfills populated. This module decides, for
 * one scan that resolved to one canonical item, which of the codes read off the
 * label should be attached to it — so the next scan of the same label resolves
 * by exact code instead of fuzzy name.
 *
 * Rules, in order of importance:
 *  - **Append-only.** The plan only ever contains inserts. A code already
 *    stored — by a human, a migration, or an earlier scan — always wins; we
 *    never update, re-source, or delete an existing row (`source` and
 *    `verified_at` on stored rows stay untouched because we never touch the
 *    row at all).
 *  - **Conflicts are skipped, not resolved.** A code already mapped to a
 *    DIFFERENT canonical item is worse than no code — writing it would make two
 *    products claim one identity. It comes back in `conflicts` for logging.
 *  - **Silent.** No UI ever hangs off this: the plan is applied fire-and-forget
 *    by `capture-identifiers-load.ts`, and an item without a code stays a
 *    completely normal item.
 */

/**
 * Global identifier types this capture may write. Mirrors the types
 * `codeMatch` (lib/inventory/catalog-match.ts) auto-matches on; `vendor_sku`
 * and `custom` are org/vendor-scoped and never captured from a scan.
 */
export type CapturedIdentifierType = 'upc' | 'ean' | 'gtin' | 'ndc' | 'mpn';

/** The already-stored rows whose value collides with a code from this scan. */
export interface StoredIdentifierRow {
  canonical_item_id: string;
  identifier_value: string;
}

interface IdentifierInsert {
  identifierType: CapturedIdentifierType;
  value: string;
}

interface IdentifierConflict {
  value: string;
  existingCanonicalItemId: string;
}

export interface IdentifierCapturePlan {
  inserts: IdentifierInsert[];
  conflicts: IdentifierConflict[];
}

/**
 * Type a validated code the way the `resolve_identifier` RPC does (digit count
 * → upc/ean/gtin/ndc, 8 digits read as UPC-E), with alphanumeric part numbers
 * as `mpn`. Returns null for anything else.
 *
 * Deliberately stricter than {@link canonicalCodes}: an all-digit string of a
 * length no real code has (say 7 digits) passes the SKU-ish read check there,
 * but as a WRITE it is more likely a truncated read than an identity — the mpn
 * shape here requires at least one letter.
 */
export function classifyCapturedCode(code: string): CapturedIdentifierType | null {
  const c = code.trim();
  if (!c) return null;
  const digits = c.replace(/[\s-]/g, '');
  if (/^\d+$/.test(digits)) {
    switch (digits.length) {
      case 8: // UPC-E
      case 12:
        return 'upc';
      case 13:
        return 'ean';
      case 14:
        return 'gtin';
      case 11:
        return 'ndc';
      default:
        return null;
    }
  }
  if (/^[A-Za-z0-9][A-Za-z0-9-]{4,31}$/.test(c) && /\d/.test(c) && /[A-Za-z]/.test(c)) {
    return 'mpn';
  }
  return null;
}

/**
 * Decide which codes from one scan to attach to the resolved canonical item.
 *
 * `codes` is re-validated through {@link canonicalCodes} (noise stripped, junk
 * dropped, idempotent for already-clean codes), so the stored value is exactly
 * the shape `codeMatch` later queries with. `stored` must hold every visible
 * `item_identifiers` row whose value matches one of the (validated) codes — any
 * type, this org's or global — since a same-value row anywhere in that space is
 * either "already stored" (ours) or a conflict (someone else's).
 */
export function planIdentifierCaptures(input: {
  canonicalItemId: string;
  codes: readonly string[];
  stored: readonly StoredIdentifierRow[];
}): IdentifierCapturePlan {
  const inserts: IdentifierInsert[] = [];
  const conflicts: IdentifierConflict[] = [];
  const seen = new Set<string>();

  for (const value of canonicalCodes([...input.codes])) {
    if (seen.has(value)) continue;
    seen.add(value);

    const identifierType = classifyCapturedCode(value);
    if (identifierType === null) continue;

    const rows = input.stored.filter((row) => row.identifier_value === value);
    const other = rows.find((row) => row.canonical_item_id !== input.canonicalItemId);
    if (other) {
      // Even if a row also maps this code to OUR item, another item claiming it
      // means the code is ambiguous — surface it, write nothing.
      conflicts.push({ value, existingCanonicalItemId: other.canonical_item_id });
      continue;
    }
    if (rows.length > 0) continue; // already ours — appending again would only churn source/verified_at

    inserts.push({ identifierType, value });
  }

  return { inserts, conflicts };
}
