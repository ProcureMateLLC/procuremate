import {
  coerceCountConfidence,
  resolveCount,
  resolveCountConfidence,
  type CountConfidence,
} from '@/lib/vision/count';
import { normalizeRegionBox, type RegionBox } from '@/lib/vision/region-box';

/** One parsed row from a describe/photo parse response. `quantity: null` means
 *  the model couldn't tell — the confirm step asks the user instead of guessing.
 *  `brand` is read from a label or stated by the operator; `reorder` is only
 *  ever stated explicitly by the operator. Field
 *  names match the client `ParsedItem` (add-inventory-api.ts) verbatim — the
 *  routes return this shape and the client casts to `ParsedItem` without a
 *  mapping step, so `reorder` (not the DB's `reorder_point`) is deliberate. */
export interface ParsedItemRow {
  name: string;
  quantity: number | null;
  unit: string;
  category?: string;
  brand?: string | null;
  /** Literal identifiers visible on packaging; never invented from a product name. */
  visible_codes?: string[];
  reorder?: number | null;
  /** Only set on the vision photo reader, which enumerates units. `low`
   *  flags a count for the review UI's "check count" hint. Absent on the chat
   *  describe path (which keeps `quantity: null` = ask-the-user semantics). */
  count_confidence?: CountConfidence;
  /** Optional 0..1000 crop from a deliberate shelf photo. */
  region_box?: RegionBox;
}

/** Lenient parse of a Claude text response into { items: ParsedItemRow[] }.
 *  Tolerates prose/code-fence wrapping by extracting the outermost {…}, and
 *  normalizes each row so a malformed model response can never leak an
 *  unexpected shape to the client: rows without a usable name are dropped,
 *  quantities are coerced to a non-negative integer or null. A response cut
 *  off mid-array can keep complete rows for the chat flow. Shelf-photo readers
 *  require a complete response so a partial shelf is never presented as complete. */
export function parseItemsJson(
  text: string,
  options: { requireComplete?: boolean } = {},
): { items: ParsedItemRow[] } {
  const trimmed = text.trim();
  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf('{');
    if (start < 0) {
      if (options.requireComplete) throw new Error('Invalid items response');
      return { items: [] };
    }
    const end = trimmed.lastIndexOf('}');
    try {
      raw =
        end > start ? JSON.parse(trimmed.slice(start, end + 1)) : salvageTruncated(trimmed, start);
    } catch {
      if (options.requireComplete) throw new Error('Incomplete items response');
      raw = salvageTruncated(trimmed, start);
    }
  }
  const items = normalizeItems(raw);
  if (options.requireComplete) {
    const rows = (raw as { items?: unknown })?.items;
    if (!Array.isArray(rows) || rows.length !== items.length) {
      throw new Error('Invalid items response');
    }
  }
  return { items };
}

/** Recover the complete item rows from a response truncated mid-JSON: cut back
 *  to each row-closing `}` in turn and re-close the array/object around the
 *  surviving prefix. Bounded by the row count, and rows never nest objects, so
 *  the first prefix that parses holds every fully-emitted row. Returns null
 *  when nothing before the cut forms a complete row. */
function salvageTruncated(trimmed: string, start: number): unknown {
  for (let end = trimmed.lastIndexOf('}'); end > start; end = trimmed.lastIndexOf('}', end - 1)) {
    try {
      return JSON.parse(trimmed.slice(start, end + 1) + ']}');
    } catch {
      // keep cutting back to the previous closed row
    }
  }
  return null;
}

function normalizeItems(raw: unknown): ParsedItemRow[] {
  const list = (raw as { items?: unknown })?.items;
  if (!Array.isArray(list)) return [];
  const items: ParsedItemRow[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const row = entry as Record<string, unknown>;
    const name = typeof row.name === 'string' ? row.name.trim() : '';
    if (!name) continue;

    // Enumerate-then-tally is opt-in per row: only the vision photo-parse prompt
    // asks for observed_units / count_confidence. When present, resolve the count
    // with the shared resolver (a `low` flag reaches the review UI); otherwise keep
    // the plain quantity + null semantics the chat describe path relies on.
    const hasCountSignal =
      Array.isArray(row.observed_units) || coerceCountConfidence(row.count_confidence) !== null;
    let quantity: number | null = toCount(row.quantity);
    let countConfidence: CountConfidence | undefined;
    if (hasCountSignal) {
      const resolved = resolveCount(row.quantity, row.observed_units);
      quantity = resolved.quantity;
      // Objective verdict wins: a disagreement can't be overridden by the model's
      // self-report (the raw Claude path has no upstream hardening).
      countConfidence = resolveCountConfidence(row.count_confidence, resolved, quantity);
    }
    const regionBox = normalizeRegionBox(row.region_box);

    items.push({
      name,
      quantity,
      unit: typeof row.unit === 'string' && row.unit.trim() ? row.unit.trim() : 'each',
      ...(typeof row.category === 'string' && row.category.trim()
        ? { category: row.category.trim() }
        : {}),
      ...(typeof row.brand === 'string' && row.brand.trim() ? { brand: row.brand.trim() } : {}),
      ...(Array.isArray(row.visible_codes)
        ? {
            visible_codes: [
              ...new Set(
                row.visible_codes
                  .filter((code): code is string => typeof code === 'string')
                  .map((code) => code.trim())
                  .filter(Boolean),
              ),
            ],
          }
        : {}),
      // The model is prompted to emit `reorder_point`; store it under the
      // client's `reorder` field name so it survives the cast to ParsedItem.
      ...(toCount(row.reorder_point) !== null ? { reorder: toCount(row.reorder_point) } : {}),
      ...(countConfidence ? { count_confidence: countConfidence } : {}),
      ...(regionBox ? { region_box: regionBox } : {}),
    });
  }
  return items;
}

/** Coerce a model-supplied count to a non-negative integer, or null when absent/unusable. */
function toCount(value: unknown): number | null {
  if (typeof value === 'string' && !value.trim()) return null;
  const n = typeof value === 'string' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return null;
  return Math.trunc(n);
}
