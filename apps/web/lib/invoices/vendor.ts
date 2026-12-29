/**
 * Vendor-name normalization for invoices (pure, no IO).
 *
 * Invoice OCR (and the occasional manual edit) produces inconsistent supplier
 * values: empty strings, sentinel placeholders like `<UNKNOWN>`, or our own
 * company / the customer's own organization mistaken for a supplier. This
 * module is the single source of truth for turning any of those into one
 * canonical "no vendor" state, so every surface that shows a supplier agrees.
 */

/**
 * The one label shown wherever an invoice has no readable supplier. Use this
 * constant everywhere — never a one-off string like `<UNKNOWN>`.
 */
export const UNKNOWN_VENDOR_LABEL = 'Unknown vendor';

/** ProcureMate's own brand names — never a real external vendor on an invoice. */
const SELF_BRAND_KEYS = ['procuremate', 'procure mate', 'procuremate ai'];

/** Sentinel / placeholder strings parsers emit for a missing vendor. */
const PLACEHOLDER_KEYS = [
  'unknown',
  'unknown vendor',
  'unknown supplier',
  'no vendor',
  'na',
  'none',
  'null',
  'undefined',
];

/**
 * Reduce a vendor name to a comparison key: lowercase, drop punctuation and
 * common company suffixes (Inc/LLC/Corp/...), collapse whitespace. Lets
 * "PROCUREMATE INC." match "procuremate" and "Anna's Shelter, LLC" match the
 * org name "Anna's Shelter". Only used for matching — the original spelling is
 * what we keep for display.
 */
function vendorKey(name: string): string {
  return (
    name
      .toLowerCase()
      // Apostrophes, quotes, angle brackets, slashes vanish so "Anna's" and
      // "Allens" — and "<UNKNOWN>" / "N/A" — collapse to the same key.
      .replace(/['’"<>/\\]/g, '')
      // Structural punctuation becomes a separator.
      .replace(/[.,()\-]/g, ' ')
      // Drop common company suffixes so "Sysco Corp." matches "sysco".
      .replace(/\b(inc|incorporated|llc|corp|corporation|company|ltd|limited|plc|gmbh|co)\b/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

/**
 * Normalize a raw vendor name into either a clean, displayable supplier name or
 * `null` when it is missing, a placeholder sentinel, ProcureMate itself, or the
 * caller's own organization — none of which are real external suppliers. Pass
 * `orgName` to catch the org-is-its-own-vendor case.
 */
export function normalizeVendorName(
  raw: string | null | undefined,
  orgName?: string | null,
): string | null {
  if (raw == null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;

  const key = vendorKey(trimmed);
  if (!key) return null;
  if (PLACEHOLDER_KEYS.includes(key)) return null;
  if (SELF_BRAND_KEYS.includes(key)) return null;

  if (orgName) {
    const orgKey = vendorKey(orgName);
    if (orgKey && orgKey === key) return null;
  }

  return trimmed;
}

/**
 * Display helper: a clean supplier name, or the single canonical
 * {@link UNKNOWN_VENDOR_LABEL} when there isn't one. Use everywhere a supplier
 * is shown so the empty-vendor label never drifts between surfaces.
 */
export function displayVendorName(raw: string | null | undefined, orgName?: string | null): string {
  return normalizeVendorName(raw, orgName) ?? UNKNOWN_VENDOR_LABEL;
}
