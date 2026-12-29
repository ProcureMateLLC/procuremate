import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as PlaceOrderModule from '@/lib/ordering/place-order';
import type { ToolResult } from '@/lib/chat/types';
import type { ActionProposal } from '@procuremate/shared-types';
import { ToolError } from '@/lib/chat/sanitize';
import { OrderProviderError, ProviderTransientError } from '@/lib/ordering/provider';
import { placeOrder } from '../ordering';
import type { ActionContext } from '../index';
import type { RetailerConnection } from '@/lib/ordering/connections-load';
import type { RetailerKey } from '@/lib/ordering/retailer';

// Only the IO seams are faked. The retailer detection, pack math and cents
// rounding stay real — they are the facts the card states and the money the
// confirm sends.
vi.mock('@/lib/buy/restock-preview-access', () => ({ requireRestockAccess: vi.fn() }));
vi.mock('@/lib/inventory/fuzzy-search', () => ({ searchInventoryFuzzy: vi.fn() }));
vi.mock('@/lib/pricing/vendor-offers-load', () => ({ loadVendorOffers: vi.fn() }));
vi.mock('@/lib/ordering/connections-load', () => ({
  loadConnections: vi.fn(),
}));
vi.mock('@/lib/ordering/ship-to-load', () => ({ loadShipToOptions: vi.fn() }));
vi.mock('@/lib/ordering/config', () => ({ missingOrderingEnv: vi.fn() }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: vi.fn(),
  rateLimiters: { ordering: { name: 'ordering' } },
}));
vi.mock('@/lib/ordering/place-order', async (importOriginal) => ({
  ...(await importOriginal<typeof PlaceOrderModule>()),
  placeRestockOrder: vi.fn(),
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: () => ({ service: true }) }));

import { searchInventoryFuzzy } from '@/lib/inventory/fuzzy-search';
import { loadVendorOffers } from '@/lib/pricing/vendor-offers-load';
import { loadConnections } from '@/lib/ordering/connections-load';
import { loadShipToOptions } from '@/lib/ordering/ship-to-load';
import { missingOrderingEnv } from '@/lib/ordering/config';
import { checkRateLimit } from '@/lib/rate-limit';
import { OrderRefusal, placeRestockOrder } from '@/lib/ordering/place-order';

const ITEM = '22222222-2222-4222-8222-222222222222';
const LOC = '44444444-4444-4444-8444-444444444444';
const LOC_B = '55555555-5555-4555-8555-555555555555';
const AMAZON_VENDOR = '66666666-6666-4666-8666-666666666666';
const WALMART_VENDOR = '77777777-7777-4777-8777-777777777777';
const OTHER_VENDOR = '88888888-8888-4888-8888-888888888888';

const session = {
  userId: 'u-1',
  email: 'manager@acme.test',
  organizationId: 'org-1',
  organizationName: 'Acme',
  vertical: 'nursing_home',
  role: 'manager',
} as ActionContext['session'];

const hit = {
  id: ITEM,
  display_name: 'Nitrile gloves',
  category: 'ppe',
  quantity_on_hand: 4,
  reorder_point: 20,
  unit: 'box',
  location: null,
  zone: null,
};

/** Offers as loadVendorOffers returns them: cheapest landed unit first. */
const offers = [
  {
    vendorId: OTHER_VENDOR,
    vendorName: 'MedSupply Direct',
    unitPrice: 0.3,
    shipping: 0,
    packSize: 100,
    landedUnit: 0.3,
    trustScore: 70,
    isDefault: false,
    verifyBeforeOrdering: false,
    quotedAt: '2026-09-20T00:00:00Z',
    sourceUrl: 'https://medsupply.example/gloves',
  },
  {
    vendorId: WALMART_VENDOR,
    vendorName: 'Walmart',
    unitPrice: 0.4,
    shipping: 0,
    packSize: 50,
    landedUnit: 0.4,
    trustScore: 80,
    isDefault: false,
    verifyBeforeOrdering: false,
    quotedAt: '2026-09-21T00:00:00Z',
    sourceUrl: 'https://www.walmart.com/ip/nitrile-gloves/12345',
  },
  {
    vendorId: AMAZON_VENDOR,
    vendorName: 'Amazon',
    unitPrice: 0.42,
    shipping: 0,
    packSize: 100,
    landedUnit: 0.42,
    trustScore: 80,
    isDefault: false,
    verifyBeforeOrdering: false,
    quotedAt: '2026-09-21T00:00:00Z',
    sourceUrl: 'https://www.amazon.com/dp/B07JGBW826',
  },
];

const connection = (
  retailer: RetailerKey,
  status: RetailerConnection['status'] = 'active',
): RetailerConnection => ({
  id: `conn-${retailer}`,
  provider: 'zinc' as const,
  retailer,
  status,
  lastVerifiedAt: '2026-09-01T00:00:00Z',
});

const building = (locationId: string, name: string, complete = true) => ({
  locationId,
  name,
  complete,
  shipTo: complete
    ? {
        name,
        line1: '1 Main St',
        line2: null,
        city: 'Springfield',
        state: 'IL',
        postalCode: '62701',
        phone: '2175550100',
      }
    : null,
  draft: {
    shipToName: '',
    addressLine1: '',
    addressLine2: '',
    city: '',
    state: '',
    postalCode: '',
    phone: '',
  },
});

function ctx(): ActionContext {
  const maybeSingle = vi.fn(() => Promise.resolve({ data: { display_name: hit.display_name } }));
  const chain: Record<string, unknown> = { maybeSingle };
  chain.select = vi.fn(() => chain);
  chain.eq = vi.fn(() => chain);
  const from = vi.fn(() => chain);
  return { sb: { from }, session, origin: 'http://test' } as unknown as ActionContext;
}

function proposalOf(result: ToolResult): ActionProposal {
  if (result.kind !== 'write' || result.proposal.tool !== 'action') {
    throw new Error('expected an action proposal');
  }
  return result.proposal;
}

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => null,
    (e: unknown) => e,
  );

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(searchInventoryFuzzy).mockResolvedValue({ items: [hit] });
  vi.mocked(loadVendorOffers).mockResolvedValue(offers);
  vi.mocked(loadConnections).mockResolvedValue([connection('amazon'), connection('walmart')]);
  vi.mocked(loadShipToOptions).mockResolvedValue([building(LOC, 'Main building')]);
  vi.mocked(missingOrderingEnv).mockReturnValue(null);
  vi.mocked(checkRateLimit).mockResolvedValue(null);
});

describe('place-order — gate', () => {
  it('is admin-only, exactly as POST /api/ordering/orders is', () => {
    expect(placeOrder.tool.name).toBe('place-order');
    expect(placeOrder.kind).toBe('ordering.place');
    expect(placeOrder.tool.adminOnly).toBe(true);
    expect(placeOrder.tool.capability).toBeUndefined();
  });
});

describe('place-order — build', () => {
  it('stages the cheapest offer at a CONNECTED store, never a scraped one', async () => {
    const proposal = proposalOf(await placeOrder.build(ctx(), { item: 'gloves', packs: 2 }));
    // MedSupply is cheapest per unit but not a store the rail can order from.
    expect(proposal.payload).toMatchObject({
      inventoryItemId: ITEM,
      vendorId: WALMART_VENDOR,
      retailer: 'walmart',
      productUrl: 'https://www.walmart.com/ip/nitrile-gloves/12345',
      packSize: 50,
      // 0.40 per unit × 50 in the pack = $20.00 the store will actually charge.
      packPriceCents: 2000,
      packs: 2,
      locationId: LOC,
    });
    expect(proposal.display.title).toBe('Order Nitrile gloves from Walmart');
    expect(proposal.display.rows).toEqual([
      { label: 'Item', value: 'Nitrile gloves · pack of 50' },
      { label: 'Store', value: 'Walmart' },
      { label: 'Price', value: '$20.00 per pack' },
      { label: 'Deliver to', value: 'Main building — 1 Main St, Springfield IL' },
      { label: 'Payment', value: 'Your connected Walmart account' },
    ]);
    expect(proposal.display.consequence).toMatch(/real order on your Walmart account/);
    expect(proposal.display.consequence).toMatch(/up to 5% over the subtotal/);
    // The pack count is the card's editable number and is not repeated as a row.
    expect(proposal.numbers).toEqual([{ key: 'packs', label: 'Packs', value: 2, min: 1 }]);
    expect(proposal.display.rows.some((row) => row.value === '2')).toBe(false);
  });

  it('falls through to the next connected store when the cheaper one is not linked', async () => {
    vi.mocked(loadConnections).mockResolvedValue([connection('amazon')]);
    const proposal = proposalOf(await placeOrder.build(ctx(), { item: 'gloves', packs: 1 }));
    expect(proposal.payload).toMatchObject({ retailer: 'amazon', packPriceCents: 4200 });
  });

  it('skips a vendor that must be verified first, because the order would be refused', async () => {
    vi.mocked(loadVendorOffers).mockResolvedValue(
      offers.map((offer) =>
        offer.vendorId === WALMART_VENDOR ? { ...offer, verifyBeforeOrdering: true } : offer,
      ),
    );
    const proposal = proposalOf(await placeOrder.build(ctx(), { item: 'gloves', packs: 1 }));
    expect(proposal.payload).toMatchObject({ retailer: 'amazon', vendorId: AMAZON_VENDOR });
  });

  it('uses the store the user named when it is linked and has an offer', async () => {
    const proposal = proposalOf(
      await placeOrder.build(ctx(), { item: 'gloves', packs: 1, store: 'Amazon' }),
    );
    expect(proposal.payload).toMatchObject({ retailer: 'amazon', vendorId: AMAZON_VENDOR });
  });

  it('refuses a named store that is not linked, and says where to link it', async () => {
    const err = await failure(
      placeOrder.build(ctx(), { item: 'gloves', packs: 1, store: 'Home Depot' }),
    );
    expect(err).toBeInstanceOf(ToolError);
    expect((err as ToolError).detail).toMatch(/The Home Depot is not linked/);
    expect((err as ToolError).detail).toMatch(/Settings → Purchasing/);
  });

  it('refuses a store the rail cannot order from at all', async () => {
    const err = await failure(
      placeOrder.build(ctx(), { item: 'gloves', packs: 1, store: 'Costco' }),
    );
    expect((err as ToolError).detail).toMatch(/cannot order from "Costco"/);
  });

  it('says no store is linked rather than inventing an offer', async () => {
    vi.mocked(loadConnections).mockResolvedValue([]);
    const err = await failure(placeOrder.build(ctx(), { item: 'gloves', packs: 1 }));
    expect((err as ToolError).detail).toMatch(/No store is linked/);
  });

  it('sends the user to Find a store when the linked stores have no current offer', async () => {
    vi.mocked(loadVendorOffers).mockResolvedValue([offers[0]!]);
    const err = await failure(placeOrder.build(ctx(), { item: 'gloves', packs: 1 }));
    expect((err as ToolError).category).toBe('not found');
    expect((err as ToolError).detail).toMatch(/Amazon, Walmart/);
    expect((err as ToolError).detail).toMatch(/Find a store/);
  });

  it('refuses an unknown item before touching any offer', async () => {
    vi.mocked(searchInventoryFuzzy).mockResolvedValue({ items: [] });
    const err = await failure(placeOrder.build(ctx(), { item: 'unicorn dust', packs: 1 }));
    expect((err as ToolError).category).toBe('not found');
    expect(loadVendorOffers).not.toHaveBeenCalled();
  });

  it('asks which building when several have a full delivery address', async () => {
    vi.mocked(loadShipToOptions).mockResolvedValue([
      building(LOC, 'Main building'),
      building(LOC_B, 'Annex'),
    ]);
    const err = await failure(placeOrder.build(ctx(), { item: 'gloves', packs: 1 }));
    expect((err as ToolError).detail).toMatch(/Which building.*Main building, Annex/);
  });

  it('uses the building the user named, and refuses one with no address', async () => {
    vi.mocked(loadShipToOptions).mockResolvedValue([
      building(LOC, 'Main building'),
      building(LOC_B, 'Annex', false),
    ]);
    const proposal = proposalOf(
      await placeOrder.build(ctx(), { item: 'gloves', packs: 1, building: 'main' }),
    );
    expect(proposal.payload).toMatchObject({ locationId: LOC });

    const err = await failure(
      placeOrder.build(ctx(), { item: 'gloves', packs: 1, building: 'Annex' }),
    );
    expect((err as ToolError).detail).toMatch(/Annex has no full delivery address/);
  });

  it('refuses when no building has a full delivery address', async () => {
    vi.mocked(loadShipToOptions).mockResolvedValue([building(LOC, 'Main building', false)]);
    const err = await failure(placeOrder.build(ctx(), { item: 'gloves', packs: 1 }));
    expect((err as ToolError).detail).toMatch(/No building has a full delivery address/);
  });
});

const payload = {
  inventoryItemId: ITEM,
  vendorId: WALMART_VENDOR,
  retailer: 'walmart' as const,
  productUrl: 'https://www.walmart.com/ip/nitrile-gloves/12345',
  packSize: 50,
  packPriceCents: 2000,
  packs: 3,
  locationId: LOC,
};

describe('place-order — confirm', () => {
  it('places the order through the cart’s seam with the cart’s line shape', async () => {
    vi.mocked(placeRestockOrder).mockResolvedValue({
      alreadyPlaced: false,
      orderId: 'order-1',
      providerOrderId: 'zinc-1',
      status: 'pending',
    });
    const receipt = await placeOrder.confirm(ctx(), payload);
    expect(placeRestockOrder).toHaveBeenCalledWith(
      expect.anything(),
      { service: true },
      {
        organizationId: 'org-1',
        locationId: LOC,
        lines: [
          {
            recommendationId: null,
            inventoryItemId: ITEM,
            productUrl: payload.productUrl,
            quantity: 3,
            packSize: 50,
            vendorId: WALMART_VENDOR,
            unitPriceDollars: 20,
          },
        ],
        // 3 packs × $20.00, in cents — the total the card approved.
        approvedTotalCents: 6000,
      },
    );
    // ceil(6000 × 1.05) = 6300: the same ceiling the drawer states.
    expect(receipt).toBe(
      "✓ Ordered 3 packs of Nitrile gloves from Walmart on your Walmart account — up to $63.00 including tax and delivery. It's under Orders; counts update when the delivery is checked in.",
    );
  });

  it.each([
    [1, 50, 'Ordered 1 pack of Nitrile gloves'],
    [1, 1, 'Ordered 1 unit of Nitrile gloves'],
    [3, 1, 'Ordered 3 units of Nitrile gloves'],
  ])('words %i ordered (pack size %i) the way the person would', async (packs, packSize, text) => {
    vi.mocked(placeRestockOrder).mockResolvedValue({
      alreadyPlaced: false,
      orderId: 'order-1',
      providerOrderId: 'zinc-1',
      status: 'pending',
    });
    const receipt = await placeOrder.confirm(ctx(), { ...payload, packs, packSize });
    expect(receipt).toContain(`✓ ${text} from Walmart`);
  });

  it('reports a same-day replay as already placed, with nothing new charged', async () => {
    vi.mocked(placeRestockOrder).mockResolvedValue({
      alreadyPlaced: true,
      orderId: 'order-1',
      providerOrderId: 'zinc-1',
      status: 'placed',
    });
    const receipt = await placeOrder.confirm(ctx(), payload);
    expect(receipt).toMatch(/already placed today \(order zinc-1\)/);
    expect(receipt).toMatch(/nothing new was charged/);
  });

  // Zinc keeps a failed or cancelled order's id, so a same-day replay finds it:
  // nothing is coming, and Argus must not say it was placed.
  it.each(['failed', 'cancelled'] as const)(
    'says an order sent earlier today that the store %s bought nothing',
    async (status) => {
      vi.mocked(placeRestockOrder).mockResolvedValue({
        alreadyPlaced: true,
        orderId: 'order-1',
        providerOrderId: 'zinc-1',
        status,
      });
      const err = await failure(placeOrder.confirm(ctx(), payload));
      expect((err as ToolError).category).toBe('invalid input');
      expect((err as ToolError).detail).toBe(
        "Walmart didn't complete the order for Nitrile gloves, so nothing was bought. See why under Orders, then try again with the same items.",
      );
    },
  );

  it('does not claim a new order succeeded when the store immediately failed it', async () => {
    vi.mocked(placeRestockOrder).mockResolvedValue({
      alreadyPlaced: false,
      orderId: 'order-1',
      providerOrderId: 'zinc-1',
      status: 'order_failed',
    });
    const err = await failure(placeOrder.confirm(ctx(), payload));
    expect((err as ToolError).detail).toContain('then try again with the same items');
  });

  it('refuses before any write when ordering is not configured', async () => {
    vi.mocked(missingOrderingEnv).mockReturnValue('ZINC_API_KEY');
    const err = await failure(placeOrder.confirm(ctx(), payload));
    expect((err as ToolError).detail).toMatch(/not switched on/);
    expect(placeRestockOrder).not.toHaveBeenCalled();
  });

  it('honours the money limiter, failing closed while Redis is down', async () => {
    vi.mocked(checkRateLimit).mockResolvedValue(new Response(null, { status: 503 }) as never);
    const err = await failure(placeOrder.confirm(ctx(), payload));
    expect((err as ToolError).detail).toMatch(/temporarily unavailable/);
    expect(placeRestockOrder).not.toHaveBeenCalled();
  });

  it('refuses when the store was unlinked after the card was staged', async () => {
    vi.mocked(loadConnections).mockResolvedValue([]);
    const err = await failure(placeOrder.confirm(ctx(), payload));
    expect((err as ToolError).detail).toMatch(/Walmart is no longer linked/);
    expect(placeRestockOrder).not.toHaveBeenCalled();
  });

  it('relays a pre-placement refusal in the route’s own words', async () => {
    vi.mocked(placeRestockOrder).mockRejectedValue(
      new OrderRefusal(
        409,
        'vendor_unverified',
        'This seller needs to be verified before ordering.',
      ),
    );
    const err = await failure(placeOrder.confirm(ctx(), payload));
    expect((err as ToolError).category).toBe('invalid input');
    expect((err as ToolError).detail).toBe('This seller needs to be verified before ordering.');
  });

  it('names the store’s refusal, but never claims an unconfirmed order was not placed', async () => {
    // The seam turns the store's own refusal into its sentence, as for the cart.
    vi.mocked(placeRestockOrder).mockRejectedValue(
      new OrderRefusal(
        409,
        'provider_rejected',
        'Walmart did not accept this order: The product is out of stock',
      ),
    );
    const rejected = await failure(placeOrder.confirm(ctx(), payload));
    expect((rejected as ToolError).detail).toBe(
      'Walmart did not accept this order: The product is out of stock',
    );

    vi.mocked(placeRestockOrder).mockRejectedValue(new ProviderTransientError('zinc', 'timed out'));
    const unconfirmed = await failure(placeOrder.confirm(ctx(), payload));
    expect(unconfirmed).toBeInstanceOf(ToolError);
    expect((unconfirmed as ToolError).detail).toMatch(/check Orders before trying again/);
    expect((unconfirmed as ToolError).detail).not.toMatch(/timed out/);
    expect(unconfirmed).not.toBeInstanceOf(OrderProviderError);
  });

  it('re-validates the edited pack count through the payload schema', () => {
    expect(placeOrder.payloadSchema.safeParse({ ...payload, packs: 0 }).success).toBe(false);
    expect(placeOrder.payloadSchema.safeParse({ ...payload, packs: 101 }).success).toBe(false);
    expect(placeOrder.payloadSchema.safeParse({ ...payload, retailer: 'costco' }).success).toBe(
      false,
    );
    expect(placeOrder.payloadSchema.safeParse(payload).success).toBe(true);
  });
});
