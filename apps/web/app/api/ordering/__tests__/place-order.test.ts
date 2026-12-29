import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// --- Mocks (IO only; pure order-building logic runs for real) ----------------
const getSession = vi.fn();
vi.mock('@/lib/auth/session', () => ({ getSession: () => getSession() }));

// Restock preview gate: pass-through here so these suites keep testing the
// route. The guard's own behavior is covered in
// lib/buy/__tests__/restock-preview-access.test.ts, and that every gated route
// still calls it is covered in app/api/__tests__/restock-gate-wiring.test.ts.
vi.mock('@/lib/buy/restock-preview-access', () => ({
  requireRestockAccess: () => Promise.resolve(null),
}));

vi.mock('@/lib/billing/guard', () => ({ requireUnlockedWorkspace: () => Promise.resolve(null) }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  rateLimiters: { ordering: {} },
}));

const loadShipToOptions = vi.fn();
vi.mock('@/lib/ordering/ship-to-load', () => ({
  loadShipToOptions: (...a: unknown[]) => loadShipToOptions(...a),
}));

const activeConnectionFor = vi.fn();
vi.mock('@/lib/ordering/connections-load', () => ({
  activeConnectionFor: (...a: unknown[]) => activeConnectionFor(...a),
}));

const ensureOrder = vi.fn();
const ensureRetailerVendor = vi.fn();
const markOrderPlaced = vi.fn();
const markOrderFailed = vi.fn();
const loadItemsAlreadyOnTheWay = vi.fn();
const loadOrderAttempt = vi.fn();
const hasUnconfirmedOrders = vi.fn();
vi.mock('@/lib/ordering/orders-load', () => ({
  loadOrderAttempt: (...a: unknown[]) => loadOrderAttempt(...a),
  hasUnconfirmedOrders: (...a: unknown[]) => hasUnconfirmedOrders(...a),
  loadItemsAlreadyOnTheWay: (...a: unknown[]) => loadItemsAlreadyOnTheWay(...a),
  ensureOrder: (...a: unknown[]) => ensureOrder(...a),
  ensureRetailerVendor: (...a: unknown[]) => ensureRetailerVendor(...a),
  markOrderPlaced: (...a: unknown[]) => markOrderPlaced(...a),
  markOrderFailed: (...a: unknown[]) => markOrderFailed(...a),
}));

const placeOrder = vi.fn();
vi.mock('@/lib/ordering/providers', () => ({
  providerForRetailer: () => ({ key: 'zinc', placeOrder: (...a: unknown[]) => placeOrder(...a) }),
}));

vi.mock('@/lib/ordering/config', () => ({
  missingOrderingEnv: () => missingEnv,
  zincApiKey: () => 'zn_test_key',
  isZincTestMode: () => true,
}));

const rpc = vi.fn().mockResolvedValue({ error: null });
const authenticatedClient = { authenticated: true };
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve(authenticatedClient),
}));
vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: () => ({ rpc: (...a: unknown[]) => rpc(...a) }),
}));

const logger = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock('@/lib/logger', () => ({ logger }));

let missingEnv: string | null = null;

import { POST } from '../orders/route';
import { retryOrderIdempotencyKey } from '@/lib/ordering/order-request';
import {
  ProviderAuthError,
  ProviderNotConfiguredError,
  ProviderRejectedError,
  ProviderTimeoutError,
} from '@/lib/ordering/provider';

const ADMIN = { userId: 'u-1', organizationId: 'o-1', role: 'owner' as const };

const SHIP_TO = {
  name: 'Receiving',
  line1: '120 Ocean Pkwy',
  line2: null,
  city: 'Brooklyn',
  state: 'NY',
  postalCode: '11218',
  phone: '7185551234',
};

function req(body: unknown) {
  return { json: () => Promise.resolve(body), headers: new Headers() } as never;
}

const validBody = {
  locationId: '11111111-1111-4111-8111-111111111111',
  lines: [
    {
      recommendationId: '22222222-2222-4222-8222-222222222222',
      inventoryItemId: '33333333-3333-4333-8333-333333333333',
      productUrl: 'https://www.amazon.com/dp/B07JGBW826',
      quantity: 2,
      packSize: 12,
      vendorId: '44444444-4444-4444-8444-444444444444',
      unitPriceDollars: 17.6,
    },
  ],
  approvedTotalCents: 3520,
};

beforeEach(() => {
  vi.resetAllMocks();
  missingEnv = null;
  getSession.mockResolvedValue(ADMIN);
  loadShipToOptions.mockResolvedValue([{ locationId: validBody.locationId, shipTo: SHIP_TO }]);
  activeConnectionFor.mockResolvedValue({
    id: 'c-1',
    provider: 'zinc',
    retailer: 'amazon',
    externalRef: 'zn_acct_1',
    status: 'active',
  });
  loadItemsAlreadyOnTheWay.mockResolvedValue([]);
  loadOrderAttempt.mockResolvedValue(null);
  hasUnconfirmedOrders.mockResolvedValue(false);
  ensureOrder.mockResolvedValue({ orderId: 'order-1', existingPlacement: null });
  ensureRetailerVendor.mockResolvedValue({ id: 'catalogue-vendor', name: 'Amazon' });
  placeOrder.mockResolvedValue({
    providerOrderId: 'ord_1',
    status: 'pending',
    alreadyExists: false,
  });
  rpc.mockResolvedValue({ error: null });
});

afterEach(() => vi.restoreAllMocks());

async function body(res: Response) {
  return (await res.json()) as {
    ok: boolean;
    data?: unknown;
    error?: { code?: string; message?: string };
  };
}

describe('POST /api/ordering/orders', () => {
  it.each(['failed', 'cancelled'])(
    'sends a fresh deterministic attempt after a confirmed %s order',
    async (status) => {
      loadOrderAttempt.mockResolvedValueOnce({ id: 'failed-1', status, providerOrderId: 'zn_OLD' });
      const res = await POST(req(validBody));
      expect(res.status).toBe(200);
      const originalKey = loadOrderAttempt.mock.calls[0]![2] as string;
      const retryKey = retryOrderIdempotencyKey(originalKey, 'failed-1');
      expect(placeOrder).toHaveBeenCalledWith(
        expect.objectContaining({ idempotencyKey: retryKey }),
        expect.anything(),
      );
      expect(loadItemsAlreadyOnTheWay).toHaveBeenCalledWith(
        authenticatedClient,
        ADMIN.organizationId,
        { itemIds: [validBody.lines[0]!.inventoryItemId], idempotencyKey: retryKey },
      );
    },
  );

  it('re-derives the retry chain and returns its already placed order after a lost response', async () => {
    loadOrderAttempt
      .mockResolvedValueOnce({ id: 'failed-1', status: 'failed', providerOrderId: 'zn_OLD' })
      .mockResolvedValueOnce({ id: 'failed-2', status: 'cancelled', providerOrderId: 'zn_OLD2' })
      .mockResolvedValueOnce({ id: 'retry-3', status: 'placed', providerOrderId: 'zn_NEW' });
    ensureOrder.mockResolvedValue({
      orderId: 'retry-3',
      existingPlacement: { providerOrderId: 'zn_NEW', status: 'placed' },
    });
    const res = await POST(req(validBody));
    const originalKey = loadOrderAttempt.mock.calls[0]![2] as string;
    const retryKey = retryOrderIdempotencyKey(
      retryOrderIdempotencyKey(originalKey, 'failed-1'),
      'failed-2',
    );
    expect(ensureOrder).toHaveBeenCalledWith(
      authenticatedClient,
      expect.objectContaining({
        request: expect.objectContaining({ idempotencyKey: retryKey }),
      }),
    );
    expect((await body(res)).data).toMatchObject({ orderId: 'retry-3', alreadyPlaced: true });
    expect(placeOrder).not.toHaveBeenCalled();
  });

  it('still refuses stock on the way from another order after an earlier attempt failed', async () => {
    loadOrderAttempt.mockResolvedValueOnce({
      id: 'failed-1',
      status: 'failed',
      providerOrderId: 'zn_OLD',
    });
    loadItemsAlreadyOnTheWay.mockResolvedValue(['Gloves']);
    const res = await POST(req(validBody));
    expect((await body(res)).error?.code).toBe('already_on_the_way');
    expect(placeOrder).not.toHaveBeenCalled();
  });

  it('blocks a fresh daily key while any earlier send for an item is unconfirmed', async () => {
    hasUnconfirmedOrders.mockResolvedValue(true);
    const res = await POST(req(validBody));
    expect(res.status).toBe(409);
    expect((await body(res)).error).toMatchObject({
      code: 'order_unconfirmed',
      message: expect.stringContaining('Nothing new was sent'),
    });
    expect(hasUnconfirmedOrders).toHaveBeenCalledWith(authenticatedClient, ADMIN.organizationId, [
      validBody.lines[0]!.inventoryItemId,
    ]);
    expect(ensureOrder).not.toHaveBeenCalled();
    expect(placeOrder).not.toHaveBeenCalled();
  });

  it('does not create a new key for an unknown failed send', async () => {
    loadOrderAttempt.mockResolvedValueOnce({
      id: 'unknown',
      status: 'failed',
      providerOrderId: null,
      error: { message: 'timeout' },
    });
    hasUnconfirmedOrders.mockResolvedValue(true);
    expect((await POST(req(validBody))).status).toBe(409);
    expect(loadOrderAttempt).toHaveBeenCalledOnce();
    expect(placeOrder).not.toHaveBeenCalled();
  });

  it('uses a new tracked attempt when reconciliation proved the old send never arrived', async () => {
    loadOrderAttempt.mockResolvedValueOnce({
      id: 'absent-1',
      status: 'failed',
      providerOrderId: null,
      error: { code: 'not_placed' },
    });
    expect((await POST(req(validBody))).status).toBe(200);
    const originalKey = loadOrderAttempt.mock.calls[0]![2] as string;
    expect(placeOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: retryOrderIdempotencyKey(originalKey, 'absent-1'),
      }),
      expect.anything(),
    );
  });

  it('saves a seller for catalogue purchases that have no existing recommendation', async () => {
    const catalogueLine = { ...validBody.lines[0]!, recommendationId: null, vendorId: undefined };
    const res = await POST(req({ ...validBody, lines: [catalogueLine] }));
    expect(res.status).toBe(200);
    expect(ensureRetailerVendor).toHaveBeenCalledWith(
      authenticatedClient,
      ADMIN.organizationId,
      'amazon',
    );
    expect(ensureOrder).toHaveBeenCalledWith(
      authenticatedClient,
      expect.objectContaining({
        request: expect.objectContaining({
          lines: [expect.objectContaining({ vendorId: 'catalogue-vendor', packSize: 12 })],
        }),
      }),
    );
  });

  it('rejects an unauthenticated caller', async () => {
    getSession.mockResolvedValue(null);
    expect((await POST(req(validBody))).status).toBe(401);
  });

  it('rejects a staff user', async () => {
    getSession.mockResolvedValue({ ...ADMIN, role: 'staff' });
    expect((await POST(req(validBody))).status).toBe(403);
  });

  it('returns 503 when ordering is not configured', async () => {
    missingEnv = 'ZINC_API_KEY';
    const res = await POST(req(validBody));
    expect(res.status).toBe(503);
    expect((await body(res)).error?.code).toBe('not_configured');
  });

  it('rejects an invalid body', async () => {
    expect((await POST(req({ locationId: 'nope' }))).status).toBe(422);
  });

  it('rejects a building with no complete address', async () => {
    loadShipToOptions.mockResolvedValue([{ locationId: validBody.locationId, shipTo: null }]);
    const res = await POST(req(validBody));
    expect(res.status).toBe(422);
    expect((await body(res)).error?.code).toBe('incomplete_ship_to');
  });

  it('rejects when the approved total exceeds the computed cap (price moved up)', async () => {
    const res = await POST(req({ ...validBody, approvedTotalCents: 99_999 }));
    expect(res.status).toBe(409);
    expect((await body(res)).error?.code).toBe('price_changed');
  });

  it('rejects a total below the actual reviewed line total', async () => {
    expect((await POST(req({ ...validBody, approvedTotalCents: 1 }))).status).toBe(409);
    expect(placeOrder).not.toHaveBeenCalled();
  });

  it('never calls the retailer when database ownership validation fails', async () => {
    ensureOrder.mockRejectedValue({ message: 'invalid: inventory item' });
    expect((await POST(req(validBody))).status).toBe(409);
    expect(placeOrder).not.toHaveBeenCalled();
  });

  // The web cart and the phone both show this sentence as it is, so it names
  // what to do in either place — there is no "Restock" to refresh on the phone.
  it('says which change stopped the order and what to do, on any device', async () => {
    ensureOrder.mockRejectedValue({ message: 'invalid: vendor' });
    const res = await POST(req(validBody));
    expect(res.status).toBe(409);
    expect((await body(res)).error).toEqual({
      code: 'cart_changed',
      message:
        'Something in this order changed since it was added — an item or its store may have been removed. Remove it from the order and choose a store again. Nothing was sent.',
    });
  });

  // One key, computed once: the on-the-way check recognises a retry of exactly
  // the order it is about to store.
  it('checks for items already on the way under the key it stores the order with', async () => {
    expect((await POST(req(validBody))).status).toBe(200);
    const [, { request }] = ensureOrder.mock.calls[0] as [
      unknown,
      { request: { idempotencyKey: string } },
    ];
    expect(loadItemsAlreadyOnTheWay).toHaveBeenCalledWith(
      authenticatedClient,
      ADMIN.organizationId,
      { itemIds: [validBody.lines[0]!.inventoryItemId], idempotencyKey: request.idempotencyKey },
    );
  });

  // The web cart, the phone and Argus share this seam, so none of them can order
  // again something already on the way.
  it.each([
    [
      ['Gloves'],
      "Gloves is already on the way, so nothing was sent. Order more once it's checked in.",
    ],
    [
      ['Gloves', 'Wipes'],
      "Gloves and Wipes are already on the way, so nothing was sent. Order more once they're checked in.",
    ],
  ])(
    'refuses items already on the way (%j), naming them, and sends nothing',
    async (names, message) => {
      loadItemsAlreadyOnTheWay.mockResolvedValue(names);
      const res = await POST(req(validBody));

      expect(res.status).toBe(409);
      expect((await body(res)).error).toEqual({ code: 'already_on_the_way', message });
      expect(ensureRetailerVendor).not.toHaveBeenCalled();
      expect(ensureOrder).not.toHaveBeenCalled();
      expect(placeOrder).not.toHaveBeenCalled();
    },
  );

  it('rejects when the retailer is not connected', async () => {
    activeConnectionFor.mockResolvedValue(null);
    const res = await POST(req(validBody));
    expect(res.status).toBe(409);
    expect((await body(res)).error?.code).toBe('not_connected');
  });

  it('rejects when a line vendor requires verification', async () => {
    ensureOrder.mockRejectedValue({ message: 'invalid: vendor requires verification' });
    const res = await POST(req(validBody));
    expect(res.status).toBe(409);
    expect((await body(res)).error?.code).toBe('vendor_unverified');
  });

  it('records placement once and leaves lifecycle changes to the database trigger', async () => {
    const res = await POST(req(validBody));
    expect(res.status).toBe(200);
    expect((await body(res)).data).toMatchObject({ orderId: 'order-1', providerOrderId: 'ord_1' });
    expect(markOrderPlaced).toHaveBeenCalledOnce();
    expect(rpc).not.toHaveBeenCalled();
    expect(ensureOrder).toHaveBeenCalledWith(
      authenticatedClient,
      expect.objectContaining({
        request: expect.objectContaining({
          lines: [expect.objectContaining({ quantity: 2, packSize: 12 })],
        }),
      }),
    );
  });

  // THE money-critical invariant: a provider rejection must NOT advance any
  // recommendation, and must mark the order failed so it can be retried.
  it('never advances a recommendation when the provider rejects the order', async () => {
    placeOrder.mockRejectedValue(new ProviderRejectedError('zinc', 'out_of_stock', 'Unavailable'));
    const res = await POST(req(validBody));

    // A definite refusal: the store's own reason, never "it may already be placed".
    expect(res.status).toBe(409);
    expect((await body(res)).error).toEqual({
      code: 'provider_rejected',
      message: 'Amazon did not accept this order: Unavailable',
    });
    expect(markOrderFailed).toHaveBeenCalledWith(expect.anything(), 'order-1', expect.anything());
    expect(markOrderPlaced).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  // No order exists at the store, so the cart (and the phone, and Argus, which
  // share this seam) must not say it may already be placed.
  it.each([
    ['refuses our credentials', new ProviderAuthError('zinc', 'Zinc rejected the API key')],
    ['has no credentials', new ProviderNotConfiguredError('zinc')],
  ])('says nothing was sent when the store %s', async (_label, error) => {
    placeOrder.mockRejectedValue(error);
    const res = await POST(req(validBody));

    expect(res.status).toBe(503);
    expect((await body(res)).error).toEqual({
      code: 'not_configured',
      message: "Ordering isn't available right now. Nothing was sent.",
    });
    expect(markOrderFailed).toHaveBeenCalledWith(expect.anything(), 'order-1', error);
    expect(rpc).not.toHaveBeenCalled();
    // A misconfiguration someone has to fix, so it is logged.
    expect(logger.error).toHaveBeenCalledWith(
      'ordering: the store refused our credentials',
      expect.objectContaining({ error: error.message }),
    );
  });

  it('keeps an order the store says exists but cannot find unconfirmed', async () => {
    placeOrder.mockRejectedValue(
      new ProviderRejectedError('zinc', 'already_exists_unresolvable', 'Could not be retrieved.'),
    );
    const res = await POST(req(validBody));

    expect(res.status).toBe(502);
    expect((await body(res)).error?.code).toBe('provider_error');
  });

  it('keeps a timed-out order unconfirmed, since the store may have it', async () => {
    placeOrder.mockRejectedValue(new ProviderTimeoutError('zinc'));
    const res = await POST(req(validBody));

    expect(res.status).toBe(502);
    expect((await body(res)).error?.code).toBe('provider_error');
  });

  // Zinc answered "already exists" with the order an earlier, unanswered send
  // created — possibly one it has since failed. It is that order, not a new one.
  it('reports a store replay of an earlier send as that order, in ProcureMate’s words', async () => {
    const replay = { providerOrderId: 'ord_OLD', status: 'order_failed', alreadyExists: true };
    placeOrder.mockResolvedValue(replay);
    const res = await POST(req(validBody));

    expect(res.status).toBe(200);
    expect((await body(res)).data).toEqual({
      orderId: 'order-1',
      providerOrderId: 'ord_OLD',
      status: 'failed',
      alreadyPlaced: true,
    });
    expect(markOrderPlaced).toHaveBeenCalledWith(expect.anything(), 'order-1', replay, 'failed');
  });

  it('does not create an order row before validation passes', async () => {
    activeConnectionFor.mockResolvedValue(null);
    await POST(req(validBody));
    expect(ensureOrder).not.toHaveBeenCalled();
  });

  // Idempotency: a retry of a cart that was ALREADY placed must not call the
  // provider again (that is a double charge) — it returns the existing order.
  it('short-circuits and never re-charges when the cart was already placed', async () => {
    ensureOrder.mockResolvedValue({
      orderId: 'order-1',
      existingPlacement: { providerOrderId: 'ord_EXISTING', status: 'placed' },
    });
    const res = await POST(req(validBody));
    expect(res.status).toBe(200);
    expect((await body(res)).data).toMatchObject({
      providerOrderId: 'ord_EXISTING',
      alreadyPlaced: true,
    });
    expect(placeOrder).not.toHaveBeenCalled();
    expect(markOrderPlaced).not.toHaveBeenCalled();
  });

  // Crash-safety: provider SUCCEEDED but the post-placement DB write throws. We
  // must NOT mark it failed (that orphans a paid order + invites a double charge)
  // — report success and best-effort re-record.
  it('returns success and never marks failed when placement succeeded but the write threw', async () => {
    markOrderPlaced
      .mockRejectedValueOnce(new Error('db connection lost'))
      .mockResolvedValue(undefined);
    const res = await POST(req(validBody));
    expect(res.status).toBe(200);
    expect((await body(res)).data).toMatchObject({ providerOrderId: 'ord_1' });
    expect(markOrderFailed).not.toHaveBeenCalled();
  });

  it('sends a deterministic idempotency key (a retry of the same cart repeats it)', async () => {
    await POST(req(validBody));
    await POST(req(validBody));
    const key1 = (placeOrder.mock.calls[0]![0] as { idempotencyKey: string }).idempotencyKey;
    const key2 = (placeOrder.mock.calls[1]![0] as { idempotencyKey: string }).idempotencyKey;
    expect(key1).toBe(key2);
    expect(key1.length).toBeLessThanOrEqual(36);
  });

  // PM-633: the store may charge up to the approved subtotal plus the documented
  // 5% tax/drift headroom (MAX_PRICE_TOLERANCE), never more.
  it('caps the store at the approved subtotal plus 5%', async () => {
    await POST(req(validBody));
    const sent = placeOrder.mock.calls[0]![0] as { maxPriceCents: number };
    expect(sent.maxPriceCents).toBe(Math.ceil(validBody.approvedTotalCents * 1.05));
  });

  it('stops after repeated confirmed failures instead of retrying forever', async () => {
    loadOrderAttempt.mockImplementation((_sb: unknown, _org: string, key: string) =>
      Promise.resolve({ id: `failed-${key}`, status: 'failed', providerOrderId: 'zn_x' }),
    );
    const res = await POST(req(validBody));
    expect(res.status).toBe(409);
    expect((await body(res)).error?.code).toBe('retry_limit');
    expect(placeOrder).not.toHaveBeenCalled();
  });
});
