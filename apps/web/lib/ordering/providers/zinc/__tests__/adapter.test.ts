import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ProviderAuthError,
  ProviderRejectedError,
  ProviderTransientError,
  type OrderRequest,
} from '@/lib/ordering/provider';

const zincRequest = vi.fn();
vi.mock('../client', () => ({ zincRequest: (...a: unknown[]) => zincRequest(...a) }));

import { zincAdapter } from '../adapter';

const REQUEST: OrderRequest = {
  retailer: 'amazon',
  idempotencyKey: 'key-1',
  maxPriceCents: 3253,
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
      recommendationId: null,
      inventoryItemId: 'item-1',
      productUrl: 'https://www.amazon.com/dp/B000000001',
      retailerProductId: null,
      quantity: 2,
      packSize: 24,
      vendorId: 'vendor-1',
      unitPriceCents: 1549,
    },
  ],
};
const CTX = { apiKey: 'zn_test_key', externalRef: null };
const alreadyExists = () => new ProviderRejectedError('zinc', 'already_exists', 'duplicate');

afterEach(() => vi.resetAllMocks());

describe('zincAdapter.findByIdempotencyKey', () => {
  it('finds the exact saved metadata key without a latest-orders cutoff', async () => {
    zincRequest.mockResolvedValue({
      orders: [{ id: 'zn_OLD', status: 'order_placed', metadata: { pm_idempotency_key: 'key-1' } }],
      total: 1,
    });
    await expect(zincAdapter.findByIdempotencyKey('key-1', CTX)).resolves.toMatchObject({
      providerOrderId: 'zn_OLD',
      state: { status: 'order_placed' },
    });
    expect(zincRequest).toHaveBeenCalledWith(
      '/orders?limit=1&metadata_key=pm_idempotency_key&metadata_value=key-1',
      { method: 'GET', apiKey: CTX.apiKey },
    );
  });

  it('reports absence only when the exact lookup confirms no results', async () => {
    zincRequest.mockResolvedValue({ orders: [], total: 0 });
    await expect(zincAdapter.findByIdempotencyKey('missing', CTX)).resolves.toBeNull();
  });

  it.each([
    {},
    { orders: [] },
    { orders: [], total: 1 },
    { orders: [{ id: 'other', metadata: { pm_idempotency_key: 'different' } }], total: 1 },
  ])('keeps an incomplete or mismatched lookup uncertain (%j)', async (response) => {
    zincRequest.mockResolvedValue(response);
    await expect(zincAdapter.findByIdempotencyKey('key-1', CTX)).rejects.toBeInstanceOf(
      ProviderTransientError,
    );
  });

  it('propagates a failed lookup instead of calling it not found', async () => {
    zincRequest.mockRejectedValue(new ProviderAuthError('zinc', 'credentials refused'));
    await expect(zincAdapter.findByIdempotencyKey('key-1', CTX)).rejects.toBeInstanceOf(
      ProviderAuthError,
    );
  });
});

describe('zincAdapter.placeOrder', () => {
  // Zinc's "already exists" means an earlier send created the order: it is read
  // back by the key stamped into its metadata.
  it('answers a replay with the order the earlier send created', async () => {
    zincRequest.mockRejectedValueOnce(alreadyExists()).mockResolvedValueOnce({
      orders: [{ id: 'zn_OLD', status: 'order_failed', metadata: { pm_idempotency_key: 'key-1' } }],
    });
    await expect(zincAdapter.placeOrder(REQUEST, CTX)).resolves.toEqual({
      providerOrderId: 'zn_OLD',
      status: 'order_failed',
      alreadyExists: true,
    });
  });

  // The order exists; only reading it back failed. That is never a refusal the
  // cart could call "not accepted", or "nothing was sent".
  it.each([
    ['refused credentials', new ProviderAuthError('zinc', 'Zinc rejected the API key')],
    ['a store error', new ProviderRejectedError('zinc', 'http_404', 'Not found')],
    ['a network failure', new ProviderTransientError('zinc', 'connection reset')],
  ])('keeps a replay it cannot read back unconfirmed after %s', async (_label, lookupErr) => {
    zincRequest.mockRejectedValueOnce(alreadyExists()).mockRejectedValueOnce(lookupErr);
    await expect(zincAdapter.placeOrder(REQUEST, CTX)).rejects.toMatchObject({
      code: 'already_exists_unresolvable',
    });
  });

  it('keeps a replay it cannot find unconfirmed', async () => {
    zincRequest.mockRejectedValueOnce(alreadyExists()).mockResolvedValueOnce({ orders: [] });
    await expect(zincAdapter.placeOrder(REQUEST, CTX)).rejects.toMatchObject({
      code: 'already_exists_unresolvable',
    });
  });
});
