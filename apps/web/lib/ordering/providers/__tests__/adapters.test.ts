import { afterEach, describe, expect, it, vi } from 'vitest';
import { getProvider, providerForRetailer, zincAdapter } from '../index';
import type { OrderRequest, ProviderContext } from '@/lib/ordering/provider';

const ctx: ProviderContext = {
  apiKey: 'zn_test_abcdefghijklmnop',
  externalRef: null,
};

const request: OrderRequest = {
  retailer: 'amazon',
  shipTo: {
    name: 'Receiving',
    line1: '120 Ocean Pkwy',
    line2: null,
    city: 'Brooklyn',
    state: 'NY',
    postalCode: '11218',
    phone: '7185551234',
  },
  lines: [
    {
      recommendationId: 'rec-1',
      inventoryItemId: 'item-1',
      productUrl: 'https://www.amazon.com/dp/B07JGBW826',
      retailerProductId: 'B07JGBW826',
      quantity: 2,
      unitPriceCents: 1760,
    },
  ],
  maxPriceCents: 3696,
  idempotencyKey: 'a3f1c2d4-7b8e-4a9f-9c1d-2e3f4a5b6c7d',
};

/** Reads the JSON body a fetch mock was called with, without stringifying BodyInit. */
function sentBody(spy: { mock: { calls: unknown[][] } }, index = 0): Record<string, unknown> {
  const init = spy.mock.calls[index]?.[1] as RequestInit | undefined;
  const raw = init?.body;
  return JSON.parse(typeof raw === 'string' ? raw : '{}') as Record<string, unknown>;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

afterEach(() => vi.restoreAllMocks());

describe('registry', () => {
  it('routes every supported retailer to Zinc today', () => {
    expect(providerForRetailer('amazon').key).toBe('zinc');
    expect(providerForRetailer('walmart').key).toBe('zinc');
  });

  it('returns the requested provider by key', () => {
    expect(getProvider('zinc')).toBe(zincAdapter);
  });
});

describe('zincAdapter.placeOrder', () => {
  it('sends the documented Zinc contract', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonResponse(201, { id: 'ord_1', status: 'pending' }));

    const res = await zincAdapter.placeOrder(request, { ...ctx, externalRef: 'zn_acct_a1b2c3d4' });

    expect(res).toEqual({ providerOrderId: 'ord_1', status: 'pending', alreadyExists: false });

    const body = sentBody(fetchSpy);
    expect(body.products).toEqual([{ url: 'https://www.amazon.com/dp/B07JGBW826', quantity: 2 }]);
    expect(body.max_price).toBe(3696);
    expect(body.idempotency_key).toBe('a3f1c2d4-7b8e-4a9f-9c1d-2e3f4a5b6c7d');
    expect(body.retailer_credentials_id).toBe('zn_acct_a1b2c3d4');
    expect(body.shipping_address).toEqual({
      first_name: 'Receiving',
      last_name: '.',
      address_line1: '120 Ocean Pkwy',
      address_line2: null,
      city: 'Brooklyn',
      state: 'NY',
      postal_code: '11218',
      phone_number: '7185551234',
      country: 'US',
    });
  });

  it('omits retailer_credentials_id when the org has no managed account', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonResponse(201, { id: 'ord_1', status: 'pending' }));

    await zincAdapter.placeOrder(request, ctx);
    const body = sentBody(fetchSpy);
    expect(body).not.toHaveProperty('retailer_credentials_id');
  });

  it('keeps the idempotency key within Zinc’s 36-character limit', () => {
    expect(request.idempotencyKey.length).toBeLessThanOrEqual(36);
  });

  // Zinc documents that already_exists on a retry means the ORIGINAL succeeded.
  // Reporting a failure there would invite the user to order a second time.
  it('treats already_exists as a success and recovers the order via metadata', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        jsonResponse(409, { error: { code: 'already_exists', message: 'dup' } }),
      )
      .mockResolvedValueOnce(
        jsonResponse(200, {
          orders: [
            { id: 'ord_other', status: 'order_placed', metadata: { pm_idempotency_key: 'other' } },
            {
              id: 'ord_1',
              status: 'order_placed',
              metadata: { pm_idempotency_key: 'a3f1c2d4-7b8e-4a9f-9c1d-2e3f4a5b6c7d' },
            },
          ],
        }),
      );

    const res = await zincAdapter.placeOrder(request, ctx);
    expect(res).toEqual({
      providerOrderId: 'ord_1',
      status: 'order_placed',
      alreadyExists: true,
    });
  });

  it('stamps the idempotency key into metadata so a duplicate can be recovered', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonResponse(201, { id: 'ord_1', status: 'pending' }));

    await zincAdapter.placeOrder(request, ctx);
    const body = sentBody(fetchSpy) as { metadata: Record<string, string> };
    expect(body.metadata.pm_idempotency_key).toBe('a3f1c2d4-7b8e-4a9f-9c1d-2e3f4a5b6c7d');
  });

  // Never guess an order id: an unresolvable duplicate may mean a real order
  // exists that we cannot link, and the operator must be told.
  it('refuses to invent an order when a duplicate cannot be resolved', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        jsonResponse(409, { error: { code: 'already_exists', message: 'dup' } }),
      )
      .mockResolvedValueOnce(jsonResponse(200, { orders: [] }));

    await expect(zincAdapter.placeOrder(request, ctx)).rejects.toMatchObject({
      code: 'already_exists_unresolvable',
    });
  });
});

describe('zincAdapter.getOrder', () => {
  it('normalises totals, tracking and failure detail', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(200, {
        id: 'ord_1',
        status: 'order_placed',
        job_result: {
          price_components: { subtotal: 3520, tax: 312, shipping: 0, total: 3832 },
          error: null,
        },
        tracking_numbers: [
          {
            carrier: 'UPS',
            tracking_number: '1Z999',
            status: 'in_transit',
            estimated_delivery_date: '2026-07-28',
          },
        ],
      }),
    );

    const state = await zincAdapter.getOrder('ord_1', ctx);
    expect(state.status).toBe('order_placed');
    expect(state.totals).toEqual({
      subtotalCents: 3520,
      taxCents: 312,
      shippingCents: 0,
      totalCents: 3832,
    });
    expect(state.tracking[0]).toEqual({
      lineIndex: 0,
      carrier: 'UPS',
      trackingNumber: '1Z999',
      status: 'in_transit',
      estimatedDelivery: '2026-07-28',
    });
    expect(state.error).toBeNull();
  });

  // Zinc's job_result as its sandbox returns it for a refused order (PM-558): the
  // reason is a plain sentence in `error`, the code sits beside it in `error_type`.
  it('surfaces a failure reason and its code, with no totals', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(200, {
        id: 'ord_1',
        status: 'order_failed',
        job_result: {
          success: false,
          error: 'Product price exceeds maximum allowed price',
          error_type: 'max_price_exceeded',
          error_details: null,
          price_components: null,
        },
        tracking_numbers: null,
      }),
    );

    const state = await zincAdapter.getOrder('ord_1', ctx);
    expect(state.totals).toBeNull();
    expect(state.tracking).toEqual([]);
    expect(state.error).toEqual({
      code: 'max_price_exceeded',
      message: 'Product price exceeds maximum allowed price',
    });
  });

  it('takes the code from error_details when error_type is absent', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(200, {
        id: 'ord_1',
        status: 'order_failed',
        job_result: {
          error: 'Item unavailable',
          error_details: { code: 'out_of_stock' },
        },
      }),
    );

    const state = await zincAdapter.getOrder('ord_1', ctx);
    expect(state.error).toEqual({ code: 'out_of_stock', message: 'Item unavailable' });
  });

  it('keeps the reason when Zinc gives no code', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(200, {
        id: 'ord_1',
        status: 'order_failed',
        job_result: { error: 'The retailer declined the order' },
      }),
    );

    const state = await zincAdapter.getOrder('ord_1', ctx);
    expect(state.error).toEqual({ code: 'unknown', message: 'The retailer declined the order' });
  });
});
