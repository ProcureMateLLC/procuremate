/** Shared product identity and review-row contracts for manual shelf scans. */
import type { CountConfidence, CountSource } from '@/lib/vision/count';
import type { RegionBox } from '@/lib/vision/region-box';

/** One provisional item from a deliberate image or sampled video frame. */
export interface VisionItem {
  image_index?: number;
  frame_time_ms?: number;
  product_name: string;
  brand?: string;
  quantity: number | null;
  unit_name?: string;
  visible_codes: string[];
  count_confidence: CountConfidence;
  /** Historical evidence retained only when merging older review rows. */
  detector_count?: number;
  count_source?: CountSource;
  raw_item?: unknown;
  region_box?: RegionBox;
}

/**
 * Flatten a `visible_codes` value (string, array, dict, or a
 * JSON/Python-literal-ish string) into a clean `string[]`. Filtering down to
 * canonical product codes (UPC/GTIN/NDC/SKU/barcode) for auto-match is a
 * separate concern — see {@link isCanonicalCode}.
 */
export function normalizeVisibleCodes(input: unknown): string[] {
  if (input == null) return [];

  if (Array.isArray(input)) {
    return input.flatMap(normalizeVisibleCodes);
  }

  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) return [];
    // A stringified list/dict (single quotes tolerated) — parse then recurse.
    if (/^[[{]/.test(trimmed)) {
      try {
        const parsed: unknown = JSON.parse(trimmed.replace(/'/g, '"'));
        if (parsed && typeof parsed === 'object') return normalizeVisibleCodes(parsed);
      } catch {
        // fall through — treat as a literal code
      }
    }
    return [trimmed];
  }

  if (typeof input === 'object') {
    return Object.values(input as Record<string, unknown>).flatMap(normalizeVisibleCodes);
  }

  // Remaining primitives (number/boolean/bigint) → their string form; symbols → drop.
  if (typeof input === 'number' || typeof input === 'boolean' || typeof input === 'bigint') {
    return [String(input)];
  }
  return [];
}

/**
 * Strip the label noise packaging prints around a real identifier, so the
 * shape checks in {@link isCanonicalCode} judge the code itself rather than
 * its punctuation (PM-414). Two conservative rules:
 *
 * 1. A single leading GS1 application identifier in parentheses — (01) GTIN,
 *    (10) batch/lot, (17) expiry, (21) serial — is dropped, so
 *    `(01)00850027643142` yields the bare GTIN. Chained element strings are
 *    NOT parsed: only the leading AI is stripped, and a remainder that still
 *    carries more AIs simply fails the shape checks.
 * 2. A common label prefix — ITEM/REF/NDC/MPN/SKU (case-insensitive, followed
 *    by `:`/`#`/space or fused straight to digits) or a bare leading `#` — is
 *    dropped. A prefix word fused to more letters (`REFRIG-123`) is left alone.
 *
 * Idempotent: an already-clean code passes through unchanged.
 */
export function stripLabelNoise(code: string): string {
  return code
    .trim()
    .replace(/^\((?:01|10|17|21)\)\s*/, '')
    .replace(/^(?:ITEM|REF|NDC|MPN|SKU)(?:\s*[:#]\s*|\s+|(?=\d))/i, '')
    .replace(/^#\s*/, '')
    .trim();
}

/**
 * True for codes safe to AUTO-MATCH a catalog item by (global product
 * identifiers). Lot numbers / best-by dates are not identity and should be kept
 * as metadata only. Heuristic: UPC-A/E (12/8), EAN-13, GTIN-14, NDC (10–11
 * digits, optionally dashed), or an alphanumeric SKU of reasonable length.
 * Callers should feed it a code already cleaned by {@link stripLabelNoise}
 * (as {@link canonicalCodes} does) — the shape checks themselves stay strict.
 */
export function isCanonicalCode(code: string): boolean {
  const c = code.trim();
  if (!c) return false;
  const digits = c.replace(/[\s-]/g, '');
  if (/^\d+$/.test(digits) && [8, 11, 12, 13, 14].includes(digits.length)) return true; // UPC/EAN/GTIN/NDC
  if (/^[A-Za-z0-9][A-Za-z0-9-]{4,31}$/.test(c) && /\d/.test(c)) return true; // SKU-ish (has a digit)
  return false;
}

/**
 * Canonical product codes only, from a raw `visible_codes` value.
 * Label noise is stripped before validating, and the STRIPPED code is what's
 * returned — the clean identifier is what merges products downstream.
 */
export function canonicalCodes(input: unknown): string[] {
  return normalizeVisibleCodes(input).map(stripLabelNoise).filter(isCanonicalCode);
}
