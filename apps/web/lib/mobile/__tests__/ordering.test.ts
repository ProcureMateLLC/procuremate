import { describe, expect, it } from 'vitest';
import type { RetailerConnection } from '@/lib/ordering/connections-load';
import type { ShipToOption } from '@/lib/ordering/ship-to-load';
import {
  buildMobileOrderingContext,
  buildMobileRetailerOrders,
  toMobilePlacedOrder,
  type UnconfirmedOrderRow,
} from '../ordering';

const draft = {
  shipToName: '',
  addressLine1: '',
  addressLine2: '',
  city: '',
  state: '',
  postalCode: '',
  phone: '',
};

const complete: ShipToOption = {
  locationId: 'loc-1',
  name: 'Main building',
  complete: true,
  shipTo: {
    name: 'Receiving',
    line1: '120 Ocean Pkwy',
    line2: null,
    city: 'Brooklyn',
    state: 'NY',
    postalCode: '11218',
    phone: '7185551234',
  },
  draft,
};
const incomplete: ShipToOption = {
  locationId: 'loc-2',
  name: 'Annex',
  complete: false,
  shipTo: null,
  draft,
};

const connection = (
  retailer: RetailerConnection['retailer'],
  status: RetailerConnection['status'],
): RetailerConnection => ({
  id: `conn-${retailer}`,
  provider: 'zinc',
  retailer,
  status,
  lastVerifiedAt: null,
});

describe('buildMobileOrderingContext', () => {
  it('lists every building, with an address only when it is complete enough to ship to', () => {
    const context = buildMobileOrderingContext({
      shipTo: [complete, incomplete],
      connections: [],
      testMode: false,
    });

    expect(context.buildings).toEqual([
      { locationId: 'loc-1', name: 'Main building', address: '120 Ocean Pkwy, Brooklyn NY' },
      { locationId: 'loc-2', name: 'Annex', address: null },
    ]);
  });

  it('offers only the stores whose connection is active, by their display name', () => {
    const context = buildMobileOrderingContext({
      shipTo: [],
      connections: [
        connection('amazon', 'active'),
        connection('walmart', 'needs_reauth'),
        connection('homedepot', 'active'),
      ],
      testMode: true,
    });

    expect(context).toEqual({
      open: true,
      testMode: true,
      buildings: [],
      stores: [
        { retailer: 'amazon', label: 'Amazon' },
        { retailer: 'homedepot', label: 'The Home Depot' },
      ],
    });
  });
});

const NOW = '2026-09-23T12:00:00.000Z';

const row = (over: Partial<UnconfirmedOrderRow> = {}): UnconfirmedOrderRow => ({
  id: 'order-1',
  retailer: 'amazon',
  status: 'pending',
  placed_at: '2026-09-23T11:58:00.000Z',
  max_price_cents: 3253,
  error: null,
  retailer_order_lines: [
    { line_position: 2, quantity: 1, pack_size: 1, inventory_items: { display_name: 'Wipes' } },
    { line_position: 1, quantity: 2, pack_size: 24, inventory_items: { display_name: 'Gloves' } },
  ],
  ...over,
});

describe('buildMobileRetailerOrders', () => {
  it('shows an order the store has not confirmed as awaiting confirmation, lines in order', () => {
    expect(buildMobileRetailerOrders([row()], NOW)).toEqual({
      orders: [
        {
          id: 'order-1',
          storeLabel: 'Amazon',
          state: 'awaiting_confirmation',
          requestedAt: '2026-09-23T11:58:00.000Z',
          maxPriceCents: 3253,
          lines: [
            { productName: 'Gloves', packs: 2, packSize: 24 },
            { productName: 'Wipes', packs: 1, packSize: 1 },
          ],
        },
      ],
    });
  });

  it.each([
    ['pending', 'awaiting_confirmation'],
    ['placing', 'awaiting_confirmation'],
    ['placed', 'awaiting_confirmation'],
    ['failed', 'not_confirmed'],
    ['cancelled', 'not_confirmed'],
  ] as const)('reads a %s order as %s', (status, state) => {
    expect(buildMobileRetailerOrders([row({ status })], NOW).orders[0]?.state).toBe(state);
  });

  // No request places an order for longer than ten minutes, so a row still
  // waiting after that will never be answered: it must end in "check with the
  // store", not wait for a month.
  it.each(['pending', 'placing'] as const)(
    'stops awaiting a %s order no request can still be placing',
    (status) => {
      const state = (placed_at: string) =>
        buildMobileRetailerOrders([row({ status, placed_at })], NOW).orders[0]?.state;
      expect(state('2026-09-23T11:51:00.000Z')).toBe('awaiting_confirmation');
      expect(state('2026-09-23T11:49:00.000Z')).toBe('not_confirmed');
    },
  );

  // Checkout already said "Order not placed" and kept the cart: the store's own
  // refusal is not an order that may still go through.
  it('leaves out an order the store refused outright', () => {
    const refused = row({
      status: 'failed',
      error: {
        message: 'Address is not deliverable',
        name: 'ProviderRejectedError',
        code: 'invalid_shipping_address',
      },
    });
    expect(buildMobileRetailerOrders([refused], NOW).orders).toEqual([]);
  });

  it('removes an unanswered order once reconciliation proves the store never received it', () => {
    const absent = row({
      status: 'failed',
      error: { code: 'not_placed', message: 'The store did not receive this order.' },
    });
    expect(buildMobileRetailerOrders([absent], NOW).orders).toEqual([]);
  });

  // A refused credential says nothing about an earlier send under the same
  // key, so the person is still told to check with the store.
  it('keeps an order whose credentials were refused', () => {
    const refused = row({
      status: 'failed',
      error: { message: 'Zinc rejected the API key', name: 'ProviderAuthError' },
    });
    expect(buildMobileRetailerOrders([refused], NOW).orders[0]?.state).toBe('not_confirmed');
  });

  it('keeps an order the store may have taken but could not be found', () => {
    const unresolved = row({
      status: 'failed',
      error: {
        message: 'Could not be retrieved.',
        name: 'ProviderRejectedError',
        code: 'already_exists_unresolvable',
      },
    });
    expect(buildMobileRetailerOrders([unresolved], NOW).orders[0]?.state).toBe('not_confirmed');
  });

  it('keeps a failure the store never answered, such as a timeout', () => {
    const timedOut = row({
      status: 'failed',
      error: { message: 'zinc request timed out', name: 'ProviderTimeoutError' },
    });
    expect(buildMobileRetailerOrders([timedOut], NOW).orders[0]?.state).toBe('not_confirmed');
  });

  it('names a store the rail no longer supports by what was stored, and a lost item plainly', () => {
    const [order] = buildMobileRetailerOrders(
      [
        row({
          retailer: 'costco',
          retailer_order_lines: [
            { line_position: 1, quantity: 1, pack_size: 1, inventory_items: null },
          ],
        }),
      ],
      NOW,
    ).orders;

    expect(order?.storeLabel).toBe('costco');
    expect(order?.lines).toEqual([{ productName: 'Item', packs: 1, packSize: 1 }]);
  });
});

describe('toMobilePlacedOrder', () => {
  it("puts a fresh placement's store status into ProcureMate's words", () => {
    expect(
      toMobilePlacedOrder({
        alreadyPlaced: false,
        orderId: 'order-1',
        providerOrderId: 'zn-1',
        status: 'order_placed',
      }),
    ).toEqual({ status: 'placed', alreadyPlaced: false });
    expect(
      toMobilePlacedOrder({
        alreadyPlaced: false,
        orderId: 'order-1',
        providerOrderId: 'zn-1',
        status: 'in_progress',
      }).status,
    ).toBe('placing');
  });

  it('passes an already-placed order through as stored', () => {
    expect(
      toMobilePlacedOrder({
        alreadyPlaced: true,
        orderId: 'order-1',
        providerOrderId: null,
        status: 'pending',
      }),
    ).toEqual({ status: 'pending', alreadyPlaced: true });
  });
});
