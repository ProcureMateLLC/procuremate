import { type NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, ok } from '@/lib/api/respond';
import { assertSameOrigin } from '@/lib/api/csrf';
import { isUuid } from '@/lib/api/is-uuid';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';
import { storeListingPrice, storeListingSchema } from '@/lib/buy/catalogue-search';
import { ensureRetailerVendor } from '@/lib/ordering/orders-load';

export const dynamic = 'force-dynamic';

/**
 * Save a listing someone picked in "Search other stores" as an item's current
 * price at that store, so the card shows it and the cart line has its seller.
 *
 * The listing came from Zinc's catalogue a moment earlier, through
 * `/api/buy/product-search`; reading it again here would charge a second call
 * for the same answer. So the browser sends the listing back and this route
 * holds it to what a listing can be: a page on a store the ordering rail buys
 * from, a positive price within bounds. The price is what the person saw; an
 * order still can't spend more than the total they approve at checkout.
 *
 * Owners and managers only, inside the Restock gate, like every price write
 * on the board. The seller is the store's own vendor row (`ensureRetailerVendor`),
 * the one a rail order is recorded against.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    if (session.role === 'staff') {
      return fail('Only owners and managers can choose a store', 403, 'capability');
    }
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    const csrf = assertSameOrigin(req);
    if (csrf) return csrf;
    const gated = await requireRestockAccess();
    if (gated) return gated;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const { id } = await params;
    if (!isUuid(id)) return fail('Item not found', 404);

    const parsed = storeListingSchema.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) return fail('Invalid listing', 422);
    const priced = storeListingPrice(parsed.data);
    if (!priced.ok) {
      if (priced.reason === 'pack_size_required')
        return fail(
          'Confirm the units in this listing before saving its price.',
          422,
          'pack_size_required',
        );
      return priced.reason === 'unit_price_too_small'
        ? fail(
            'Each unit in that pack costs less than a cent, so it can’t be saved as a price. It can still be bought from the cart.',
            422,
            'unit_price_too_small',
          )
        : fail('That listing isn’t at a store ProcureMate can order from.', 422, 'not_orderable');
    }
    const { price } = priced;

    const sb = await createClient();
    const { data: owned, error: ownedError } = await sb
      .from('inventory_items')
      .select('id')
      .eq('id', id)
      .eq('organization_id', session.organizationId)
      .is('removed_at', null)
      .maybeSingle();
    if (ownedError) throw ownedError;
    if (!owned) return fail('Item not found', 404);

    const vendor = await ensureRetailerVendor(sb, session.organizationId, price.retailer);
    // A newer quote for the same seller and item demotes the older one
    // (trigger vendor_prices_demote_old), so the card reads this one.
    const { error } = await sb.from('vendor_prices').insert({
      organization_id: session.organizationId,
      vendor_id: vendor.id,
      inventory_item_id: id,
      unit_price: price.unitPrice,
      pack_size: price.packSize,
      shipping: price.shipping,
      source: price.source,
      image_url: price.imageUrl,
      notes: 'Chosen in Search other stores',
    });
    if (error) throw error;

    return ok({ vendorId: vendor.id, vendorName: vendor.name });
  } catch (err) {
    return fromError(err);
  }
}
