import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { lineNameMatches } from '@/lib/inventory/name-match';

/**
 * Invoice price ingestion → `vendor_prices`.
 *
 * A confirmed invoice line is the most authoritative price signal we have: a
 * real vendor charged a real price. This writes those prices into the
 * `vendor_prices` cache the procurement engine ranks on, tagged `source='invoice'`
 * so the engine can treat them as ground truth. Inserts go through the caller's
 * RLS-scoped client; the `vendor_prices_demote_old` trigger flips prior current
 * rows per (vendor, item). Best-effort — callers run this after the confirm has
 * already committed, so a price-write failure never undoes the inventory change.
 *
 */

export interface InvoicePriceLine {
  inventoryItemId: string;
  unitPrice: number | null;
}

export async function ingestInvoiceLinePrices(
  sb: Pick<SupabaseClient<Database>, 'from'>,
  args: {
    organizationId: string;
    vendorId: string;
    quotedAt: string; // ISO timestamp — the invoice date when known, else now
    lines: InvoicePriceLine[];
  },
): Promise<{ written: number }> {
  // A $0 entry would always win price ranking, so zero/negative/missing skip.
  const rows = args.lines
    .filter((l) => l.unitPrice != null && Number.isFinite(l.unitPrice) && l.unitPrice > 0)
    .map((l) => ({
      organization_id: args.organizationId,
      vendor_id: args.vendorId,
      inventory_item_id: l.inventoryItemId,
      unit_price: l.unitPrice!,
      quoted_at: args.quotedAt,
      source: 'invoice',
      is_current: true,
    }));

  if (rows.length === 0) return { written: 0 };

  const { error } = await sb.from('vendor_prices').insert(rows as never);
  if (error) throw new Error(error.message);
  return { written: rows.length };
}

interface ParsedLineLike {
  description?: string | null;
  unit_price?: number | null;
}

/**
 * Recover a confirmed line's unit price from the invoice's `parsed_lines` by
 * matching the inventory item's display name to a parsed-line description —
 * the same substring rule `reviewInvoice` uses to pair lines to items. Returns
 * the price only on an unambiguous single match with a usable (> 0) value, so
 * we never attribute a guessed price to the wrong item.
 */
export function unitPriceFromParsedLines(
  displayName: string,
  parsedLines: ParsedLineLike[],
): number | null {
  const needle = displayName.trim().toLowerCase();
  if (!needle) return null;
  const hits = parsedLines.filter((l) => {
    const d = (l.description ?? '').toString().toLowerCase();
    return lineNameMatches(d, needle);
  });
  if (hits.length !== 1) return null;
  const p = hits[0]!.unit_price;
  return typeof p === 'number' && Number.isFinite(p) && p > 0 ? p : null;
}
