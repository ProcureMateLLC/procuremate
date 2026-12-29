/**
 * Vendor price quotes — the Argus tool behind the × on a price row of the
 * inventory item page (DELETE /api/inventory/[id]/price). The write goes
 * through `removeVendorPrice`, the same seam the route calls.
 *
 * No role gate anywhere: that route enforces session, the billing guard, and a
 * rate limit and nothing else, and the `vendor_prices_delete` RLS policy
 * (0015_vendor_pricing.sql) tests org membership with no role check — so an
 * adminOnly or a capability here would refuse people the button admits.
 *
 * Money. `vendor_prices.unit_price` is numeric(10,2) DOLLARS for ONE unit and
 * `pack_size` is how many units come in the purchasable pack; the landed price
 * is unit × pack + shipping (`lib/buy/pack.ts`, which calls losing that
 * distinction "a money bug, not a labelling one"). The card prints the landed
 * total first and the per-unit price beside it, exactly as the item page does,
 * and has no editable number — a price is not something to re-type on the way
 * to deleting it.
 */
import { z } from 'zod';
import { landedPackPrice, normalizePackSize } from '@/lib/buy/pack';
import { ToolError } from '@/lib/chat/sanitize';
import { removeVendorPrice } from '@/lib/pricing/manage';
import type { ActionContext, ActionDefinition } from './index';
import { refusalToToolError } from './refusal';

interface Quote {
  id: string;
  vendor: string;
  /** Dollars for ONE unit, never for the pack. */
  unitPrice: number;
  packSize: number;
  shipping: number;
}

interface QuoteRow {
  id: string;
  unit_price: number | string | null;
  pack_size: number | null;
  shipping: number | string | null;
  vendors: { name: string } | { name: string }[] | null;
}

const QUOTE_SELECT = 'id, unit_price, pack_size, shipping, vendors(name)';

const vendorNameOf = (v: QuoteRow['vendors']): string =>
  (Array.isArray(v) ? v[0]?.name : v?.name) ?? 'Unknown';

const toQuote = (r: QuoteRow): Quote => ({
  id: r.id,
  vendor: vendorNameOf(r.vendors),
  unitPrice: Number(r.unit_price ?? 0),
  packSize: normalizePackSize(r.pack_size),
  shipping: Number(r.shipping ?? 0),
});

/** The quote as the item page prints it: landed total, then what makes it up. */
function formatQuote(q: Quote): string {
  const each = `$${q.unitPrice.toFixed(2)}/ea`;
  if (q.packSize === 1 && q.shipping === 0) return each;
  const landed = landedPackPrice(q.unitPrice, q.packSize) + q.shipping;
  const pack = q.packSize > 1 ? ` for a ${q.packSize}-pack` : '';
  const ship = q.shipping > 0 ? ` + $${q.shipping.toFixed(2)} shipping` : '';
  return `$${landed.toFixed(2)} delivered${pack} (${each}${ship})`;
}

async function findItemName(ctx: ActionContext, itemId: string): Promise<string> {
  const { data, error } = await ctx.sb
    .from('inventory_items')
    .select('display_name')
    .eq('id', itemId)
    .eq('organization_id', ctx.session.organizationId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new ToolError('not found', 'No such item — search-inventory shows the ids.');
  return (data.display_name ?? '').trim() || 'that item';
}

/** The item's current quotes, cheapest per-unit first — what the page lists. */
async function currentQuotes(ctx: ActionContext, itemId: string): Promise<Quote[]> {
  const { data, error } = await ctx.sb
    .from('vendor_prices')
    .select(QUOTE_SELECT)
    .eq('inventory_item_id', itemId)
    .eq('organization_id', ctx.session.organizationId)
    .eq('is_current', true)
    .order('unit_price', { ascending: true });
  if (error) throw new Error(error.message);
  return ((data ?? []) as unknown as QuoteRow[]).map(toQuote);
}

/**
 * One quote by id, org- and item-scoped. Deliberately NOT filtered to
 * is_current: a quote demoted between staging and confirm (someone re-priced
 * that vendor meanwhile) is still the row the card named, and is still the row
 * the button would delete.
 */
async function findQuote(
  ctx: ActionContext,
  itemId: string,
  priceId: string,
): Promise<Quote | null> {
  const { data, error } = await ctx.sb
    .from('vendor_prices')
    .select(QUOTE_SELECT)
    .eq('id', priceId)
    .eq('inventory_item_id', itemId)
    .eq('organization_id', ctx.session.organizationId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data ? toQuote(data) : null;
}

const vendorList = (quotes: Quote[]): string => quotes.map((q) => q.vendor).join(', ');

/** Resolve the named vendor to exactly one quote, or ask — never guess. */
function pickQuote(quotes: Quote[], vendor: string | undefined, itemName: string): Quote {
  if (vendor === undefined) {
    const only = quotes[0];
    if (!only || quotes.length > 1)
      throw new ToolError('invalid input', `Which vendor? ${vendorList(quotes)}`);
    return only;
  }
  const needle = vendor.trim().toLowerCase();
  const exact = quotes.filter((q) => q.vendor.toLowerCase() === needle);
  const matches =
    exact.length > 0 ? exact : quotes.filter((q) => q.vendor.toLowerCase().includes(needle));
  const first = matches[0];
  if (!first)
    throw new ToolError(
      'not found',
      `No ${vendor} price for ${itemName} — we have ${vendorList(quotes)}.`,
    );
  if (matches.length > 1)
    throw new ToolError('invalid input', `Which vendor? ${vendorList(matches)}`);
  return first;
}

const removeVendorPriceInput = z.object({
  itemId: z.string().uuid().describe('From search-inventory.'),
  vendor: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      'The vendor whose quote to remove, named as item-prices lists it. Omit only when the item has exactly one current quote.',
    ),
});

const removeVendorPricePayload = z.object({
  itemId: z.string().uuid(),
  priceId: z.string().uuid(),
});

/** Said on the card and nowhere else in the product: deleting does not promote. */
const GONE_FOR_GOOD =
  'Nothing is promoted in its place — the item loses this vendor’s current price, the Buy comparison drops an option, and the quote leaves the price history.';

export const removeVendorPriceAction: ActionDefinition<
  z.infer<typeof removeVendorPriceInput>,
  z.infer<typeof removeVendorPricePayload>
> = {
  kind: 'price.remove',
  tool: {
    name: 'remove-vendor-price',
    description:
      "Remove ONE vendor's price quote from an inventory item — the × on a price row of the item page. Ground the itemId with search-inventory and name the vendor as item-prices lists it; with more than one current quote and no vendor given, this asks which. Refuses when the item has no current prices, or the named vendor has none. Anyone who can open the item page can do this. Stages a card the user confirms; it deletes that one quote and nothing else — the vendor itself stays (remove-vendor is a different tool), and stock, pars, and orders are untouched.",
    inputSchema: removeVendorPriceInput,
  },
  payloadSchema: removeVendorPricePayload,

  async build(ctx, { itemId, vendor }) {
    const [itemName, quotes] = await Promise.all([
      findItemName(ctx, itemId),
      currentQuotes(ctx, itemId),
    ]);
    if (quotes.length === 0)
      throw new ToolError('not found', `We have no current prices for ${itemName}.`);
    const quote = pickQuote(quotes, vendor, itemName);
    return {
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'price.remove',
        display: {
          title: `Remove ${quote.vendor} price for ${itemName}`,
          rows: [
            { label: 'Item', value: itemName },
            { label: 'Vendor', value: quote.vendor },
            { label: 'Price', value: formatQuote(quote) },
          ],
          consequence: GONE_FOR_GOOD,
        },
        payload: { itemId, priceId: quote.id },
      },
    };
  },

  async confirm(ctx, { itemId, priceId }) {
    // Read fresh rather than carried in the payload: the receipt names the
    // quote as it is now, and an id that is not this org's stops here.
    const itemName = await findItemName(ctx, itemId);
    const quote = await findQuote(ctx, itemId, priceId);
    const gone = `That price is no longer on ${itemName} — ask for its prices again.`;
    if (!quote) throw new ToolError('not found', gone);
    let removed: boolean;
    try {
      ({ removed } = await removeVendorPrice(ctx.sb, {
        organizationId: ctx.session.organizationId,
        inventoryItemId: itemId,
        priceId,
      }));
    } catch (err) {
      // The seam's own refusal reaches the receipt as its sentence. The one it
      // raises is PRICE_IN_USE_REFUSAL: a quote a savings recommendation points
      // at cannot be deleted at all, so "temporary failure" would send the user
      // back to retry it forever — after a card that promised the Buy
      // comparison would drop an option.
      throw refusalToToolError(err);
    }
    // PostgREST calls a delete that matched nothing a success. The seam reports
    // the difference; printing a receipt for a deletion that did not happen
    // would be worse than refusing.
    if (!removed) throw new ToolError('not found', gone);
    return `✓ Removed the ${quote.vendor} price for ${itemName} — ${formatQuote(quote)}.`;
  },
};
