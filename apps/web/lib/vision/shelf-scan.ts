import type { createClient } from '@/lib/supabase/server';
import { topCatalogMatch, type CatalogSuggestion } from '@/lib/inventory/catalog-match';
import { parseShelfItems, ShelfParseIncompleteError } from '@/lib/vision/shelf-parse';
import type { CountConfidence } from '@/lib/vision/count';
import { canonicalCodes } from '@/lib/vision/normalize';
import type { RegionBox } from '@/lib/vision/region-box';

/**
 * Shared shelf-photo identification for every scan client (the web snap-shelf
 * upload and the native Scan tab). Both surfaces must see the same products,
 * the same canonical codes, and the same catalog suggestions, so the metered read
 * call and the catalog fan-out live here rather than in either route.
 */

// A shelf photo yields a handful of products; cap the fan-out of catalog lookups.
const MAX_PRODUCTS = 40;

interface ShelfScanItem {
  name: string;
  quantity: number | null;
  unit: string;
  brand: string | null;
  category?: string;
  reorder?: number | null;
  /** Canonical product codes (UPC/GTIN/NDC/SKU) read off the label, if any. */
  visible_codes: string[];
  /** Best catalog match for the detected name/codes, or null. */
  suggestion: CatalogSuggestion | null;
  /** `low` when the count couldn't be trusted — the review UI flags it to check. */
  count_confidence: CountConfidence;
  region_box?: RegionBox;
}

export interface ShelfScanResult {
  items: ShelfScanItem[];
  engine: 'claude';
}

/**
 * Identifies products in a single shelf/bin photo via the shared Claude reader and
 * attaches a best-guess catalog match per product. Never writes a count — the
 * caller decides what to do with a provisional reading.
 */
export async function identifyShelfItems(
  supabase: Awaited<ReturnType<typeof createClient>>,
  input: Parameters<typeof parseShelfItems>[0] & { roomId?: string | undefined },
): Promise<ShelfScanResult> {
  const products = (await parseShelfItems(input)).items;
  if (products.length > MAX_PRODUCTS) throw new ShelfParseIncompleteError();
  const items = await Promise.all(
    products.map(async (product): Promise<ShelfScanItem> => {
      const codes = canonicalCodes(product.visible_codes);
      return {
        name: product.name,
        quantity: product.quantity,
        unit: product.unit,
        brand: product.brand ?? null,
        ...(product.category ? { category: product.category } : {}),
        ...(product.reorder !== undefined ? { reorder: product.reorder } : {}),
        visible_codes: codes,
        count_confidence: product.quantity === null ? 'low' : (product.count_confidence ?? 'low'),
        ...(product.region_box ? { region_box: product.region_box } : {}),
        // Code-first match (UPC/GTIN → catalog), then fuzzy name. When the caller
        // named a room, the match is narrowed to that room's row so a confirmed
        // count lands on the shelf that was photographed.
        suggestion: await topCatalogMatch(
          supabase,
          input.organizationId,
          product.name,
          codes,
          input.roomId,
        ),
      };
    }),
  );

  return { items, engine: 'claude' };
}
