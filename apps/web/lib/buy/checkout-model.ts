import { detectRetailer, type RetailerKey } from '@/lib/ordering/retailer';

/**
 * The most packs one order line may ask for. The checkout schema
 * (`placeOrderBodySchema`) refuses more, so the card and the cart stop here and
 * say so rather than letting a large shortfall fail at checkout.
 */
export const MAX_PACKS_PER_LINE = 100;

export interface CartLine {
  key: string;
  name: string;
  category: string | null;
  vendorId: string;
  vendorName: string;
  /**
   * Price of ONE PACK — what the store charges for the thing behind productUrl.
   * This, not the per-unit price, is what multiplies by `qty`: a retailer sells
   * the 21-count bottle, not one capsule, so pricing the line per unit
   * under-states the charge by the pack size.
   */
  packPrice: number;
  /** Units in one pack (1 = sold singly). Kept so the cart can say "2 x 21 ct". */
  packSize: number;
  /** Per-unit price, for display only — never multiplied by qty. */
  unitPrice: number;
  /** Number of PACKS, not units. */
  qty: number;
  /** inventory_items.id — what we're restocking. */
  itemId: string;
  /** Verified retailer product URL, or null when we only have a price. */
  productUrl: string | null;
  /**
   * The retailer's own photo of this listing (PM-520), for the drawer's
   * thumbnail only. Never sent to checkout; absent on carts saved before it.
   */
  imageUrl?: string | null;
  /** Linked recommendation, advanced to `purchased` when the order is placed. */
  recId: string | null;
  /**
   * The ordering rail refuses this seller (it must be verified first), so the
   * line is bought at the store even when its page is on a connected retailer.
   */
  buyAtStore?: boolean;
}

/**
 * Pure grouping of a cart into what can and cannot be ordered in-platform.
 *
 * One provider order goes to one retailer, so orderable lines are grouped by
 * retailer. A line is orderable only when its product URL resolves to a
 * supported retailer AND that retailer has an active connection — otherwise it
 * is external (price discovery only), honouring PM-290: a scraped result must
 * never look purchasable in-platform. A line whose seller the rail refuses is
 * external whatever its page, so it can neither be sent nor block the lines
 * that can.
 */

interface CheckoutLine extends CartLine {
  retailer: RetailerKey;
}

export interface RetailerGroup {
  retailer: RetailerKey;
  connected: boolean;
  lines: CheckoutLine[];
  subtotal: number;
}

interface CheckoutModel {
  /** Groups that can be placed now (connected). */
  orderable: RetailerGroup[];
  /** Groups whose retailer is supported but not connected. */
  needsConnection: RetailerGroup[];
  /** Lines with no supported retailer — external link only. */
  external: CartLine[];
}

export function buildCheckoutModel(
  lines: CartLine[],
  connectedRetailers: ReadonlySet<string>,
): CheckoutModel {
  const groups = new Map<RetailerKey, CheckoutLine[]>();
  const external: CartLine[] = [];

  for (const line of lines) {
    const resolved = line.productUrl && !line.buyAtStore ? detectRetailer(line.productUrl) : null;
    if (!resolved) {
      external.push(line);
      continue;
    }
    const bucket = groups.get(resolved.retailer) ?? [];
    bucket.push({ ...line, retailer: resolved.retailer });
    groups.set(resolved.retailer, bucket);
  }

  const orderable: RetailerGroup[] = [];
  const needsConnection: RetailerGroup[] = [];

  for (const [retailer, groupLines] of groups) {
    // qty is PACKS and packPrice is what one pack costs, so this is the real
    // charge — pricing it per unit is what under-stated the total before.
    const subtotal = groupLines.reduce((s, l) => s + l.qty * l.packPrice, 0);
    const connected = connectedRetailers.has(retailer);
    const group: RetailerGroup = { retailer, connected, lines: groupLines, subtotal };
    (connected ? orderable : needsConnection).push(group);
  }

  return { orderable, needsConnection, external };
}
