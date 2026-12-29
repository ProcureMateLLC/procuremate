// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { zincAdapter } from '@/lib/ordering/providers/zinc/adapter';
import { zincRequest } from '@/lib/ordering/providers/zinc/client';
import { getZincProductOffers, searchZincProducts } from '@/lib/ordering/providers/zinc/catalog';
import {
  ProviderRejectedError,
  type OrderRequest,
  type ProviderOrderState,
} from '@/lib/ordering/provider';
import { detectRetailer, type RetailerKey } from '@/lib/ordering/retailer';
import { settleSandboxOrder } from './sandbox-poll';

/**
 * Zinc CONTRACT tests — the guard that a mocked unit test cannot be.
 *
 * Every Zinc call the ordering rail makes is sent to Zinc's SANDBOX through the
 * real client and adapter, with the exact request shapes production builds. If
 * Zinc renames a field, changes a status word, or stops echoing what the
 * adapter reads back, it fails HERE — not on the first real order a customer
 * places. Production has never placed an order (2026-09-22 audit), so this is
 * also the first end-to-end proof that the rail works at all.
 *
 * The key is `ZINC_TEST_API_KEY` (must start with `zn_test_`; anything else is
 * refused), else one is minted from Zinc's anonymous `POST /sandbox/keys`.
 * Sandbox keys are never metered and their data is isolated from production.
 * Zinc's sandbox simulates outcomes by product URL; the two used here are the
 * success and price-exceeded products.
 *
 * Metering is mocked: what the org is charged for a catalogue call is a unit
 * concern (lib/ordering/providers/zinc/__tests__/catalog.test.ts), and this file
 * has no Supabase to record it in.
 */

vi.mock('@/lib/ai-credit/record', () => ({ recordAiUsage: vi.fn(() => Promise.resolve()) }));

const TEST_PREFIX = 'zn_test_';
const SANDBOX_KEYS_URL = 'https://api.zinc.com/sandbox/keys';
const SUCCESS_URL = 'https://zinc.com/shop/products/test-success';
const PRICE_EXCEEDED_URL = 'https://zinc.com/shop/products/test-price-exceeded';

const configured = process.env.ZINC_TEST_API_KEY;
if (configured && !configured.startsWith(TEST_PREFIX)) {
  throw new Error(
    `ZINC_TEST_API_KEY must be a Zinc sandbox key (${TEST_PREFIX}…). Refusing to run.`,
  );
}

/** Find the minted key anywhere in the sandbox response, whatever field carries it. */
function findTestKey(value: unknown): string | null {
  if (typeof value === 'string') return value.startsWith(TEST_PREFIX) ? value : null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findTestKey(item);
      if (found) return found;
    }
    return null;
  }
  if (value && typeof value === 'object') {
    for (const item of Object.values(value as Record<string, unknown>)) {
      const found = findTestKey(item);
      if (found) return found;
    }
  }
  return null;
}

let apiKey: string | null = configured ?? null;
let skipReason: string | null = null;

function notice(message: string): void {
  process.stderr.write(`[zinc-contract] ${message}\n`);
}

beforeAll(async () => {
  if (apiKey) return;
  let res: Response;
  try {
    res = await fetch(SANDBOX_KEYS_URL, { method: 'POST', signal: AbortSignal.timeout(20_000) });
  } catch (err) {
    skipReason = `could not reach Zinc's sandbox: ${err instanceof Error ? err.message : String(err)}`;
    return;
  }
  if (res.status === 429 || res.status === 503) {
    skipReason = `Zinc refused to mint a sandbox key (${res.status}); set ZINC_TEST_API_KEY instead`;
    return;
  }
  if (!res.ok) {
    skipReason = `sandbox key request returned ${res.status}`;
    return;
  }
  apiKey = findTestKey(await res.json().catch(() => null));
  if (!apiKey) skipReason = 'sandbox key response carried no zn_test_ key';
}, 30_000);

afterAll(() => {
  if (skipReason) {
    notice(`SKIPPED — ${skipReason}. The Zinc contract was NOT verified for this change.`);
  }
});

const ctx = () => ({ apiKey: apiKey!, externalRef: null });

function request(productUrl: string, idempotencyKey: string): OrderRequest {
  return {
    retailer: 'amazon',
    shipTo: {
      name: 'ProcureMate Contract Test',
      line1: '1 Main St',
      line2: null,
      city: 'Springfield',
      state: 'IL',
      postalCode: '62701',
      phone: '2175550100',
    },
    lines: [
      {
        recommendationId: null,
        inventoryItemId: '00000000-0000-4000-8000-000000000001',
        productUrl,
        retailerProductId: null,
        quantity: 1,
        unitPriceCents: 1000,
        packSize: 1,
      },
    ],
    maxPriceCents: 1500,
    idempotencyKey,
  };
}

/** Zinc places orders asynchronously; read until it settles or the budget ends. */
async function settle(providerOrderId: string): Promise<ProviderOrderState> {
  const receipt = await settleSandboxOrder(providerOrderId, (id) =>
    zincAdapter.getOrder(id, ctx()),
  );
  // Only opaque sandbox IDs, states and timings. Never log the response body,
  // credentials, addresses, retailer account handles or payment information.
  notice(
    JSON.stringify({
      orderId: providerOrderId,
      status: receipt.state.status,
      elapsedMs: receipt.elapsedMs,
      polls: receipt.polls,
    }),
  );
  return receipt.state;
}

// Zinc's ceiling for an idempotency key is 36 characters; the production key is
// a 36-char hash, so the fixture keys here are held to the same length.
const key = (label: string) => `pm-contract-${label}-${Date.now()}`.slice(0, 36);

const meter = { orgId: 'contract-test-org' };

/**
 * A real product id at this store, found the way production finds one: the
 * catalogue search's page URL, read by the ordering rail's own `detectRetailer`.
 */
async function firstProductId(retailer: RetailerKey): Promise<string | null> {
  const listings = await searchZincProducts('nitrile gloves', retailer, { apiKey: apiKey! }, meter);
  for (const listing of listings) {
    const productId = detectRetailer(listing.url)?.productId;
    if (productId) return productId;
  }
  return null;
}

/** The fields of Zinc's per-seller offer that `getZincProductOffers` reads. */
interface RawOffer {
  price?: unknown;
  condition?: unknown;
  available?: unknown;
  shipping_options?: { price?: unknown; delivery_days?: { max?: unknown } | null }[] | null;
}

describe('Zinc contract (sandbox)', () => {
  it('lists and manages a retailer account on the customer’s behalf', async (t) => {
    if (!apiKey) return t.skip(skipReason ?? 'no sandbox key');
    const created = await zincRequest<{ id: string; short_id?: string }>('/managed-accounts', {
      method: 'POST',
      body: {
        retailer: 'amazon',
        email: 'contract@procuremate.test',
        password: 'not-a-real-password',
      },
      apiKey: apiKey,
    });
    // The connections route persists short_id ?? id as the org's opaque handle;
    // an order then references it as retailer_credentials_id.
    const handle = created.short_id ?? created.id;
    expect(handle).toEqual(expect.any(String));
    expect(handle.length).toBeGreaterThan(0);

    await zincRequest(`/managed-accounts/${encodeURIComponent(handle)}`, {
      method: 'DELETE',
      apiKey: apiKey,
    });
  });

  it('places an order, settles it, and reports totals in cents the way the adapter reads them', async (t) => {
    if (!apiKey) return t.skip(skipReason ?? 'no sandbox key');
    const placed = await zincAdapter.placeOrder(request(SUCCESS_URL, key('ok')), ctx());
    expect(placed.alreadyExists).toBe(false);
    expect(placed.providerOrderId).toEqual(expect.any(String));
    expect(['pending', 'in_progress', 'order_placed']).toContain(placed.status);

    const state = await settle(placed.providerOrderId);
    expect(state.status).toBe('order_placed');
    expect(state.error).toBeNull();
    expect(state.totals).not.toBeNull();
    // price_components are integer cents — the one provider-trusted money
    // assumption in the adapter (see normalise()).
    for (const cents of Object.values(state.totals!)) {
      expect(Number.isInteger(cents)).toBe(true);
      expect(cents).toBeGreaterThanOrEqual(0);
    }
    expect(state.totals!.totalCents).toBeGreaterThan(0);
    expect(Array.isArray(state.tracking)).toBe(true);
  });

  it('answers a replayed idempotency key with the ORIGINAL order, never a second one', async (t) => {
    if (!apiKey) return t.skip(skipReason ?? 'no sandbox key');
    const idempotencyKey = key('replay');
    const first = await zincAdapter.placeOrder(request(SUCCESS_URL, idempotencyKey), ctx());
    const again = await zincAdapter.placeOrder(request(SUCCESS_URL, idempotencyKey), ctx());
    expect(again.alreadyExists).toBe(true);
    expect(again.providerOrderId).toBe(first.providerOrderId);
  });

  it('recovers a missing provider id by exact metadata lookup and proves an unused key absent', async (t) => {
    if (!apiKey) return t.skip(skipReason ?? 'no sandbox key');
    const idempotencyKey = key('lookup');
    const placed = await zincAdapter.placeOrder(request(SUCCESS_URL, idempotencyKey), ctx());
    // An unrelated latest order must not affect a lookup or an absence decision.
    await zincAdapter.placeOrder(request(SUCCESS_URL, key('other')), ctx());
    const recovered = await zincAdapter.findByIdempotencyKey(idempotencyKey, ctx());
    expect(recovered?.providerOrderId).toBe(placed.providerOrderId);
    expect(recovered?.state.status).toBeDefined();
    await expect(zincAdapter.findByIdempotencyKey(key('absent'), ctx())).resolves.toBeNull();
  });

  it('maps a refused order to a failure with a code, not a silent success', async (t) => {
    if (!apiKey) return t.skip(skipReason ?? 'no sandbox key');
    let placedId: string | null = null;
    try {
      const placed = await zincAdapter.placeOrder(request(PRICE_EXCEEDED_URL, key('over')), ctx());
      placedId = placed.providerOrderId;
    } catch (err) {
      // Refused up front: the adapter surfaces the provider's own code.
      expect(err).toBeInstanceOf(ProviderRejectedError);
      expect((err as ProviderRejectedError).code).toBe('max_price_exceeded');
      return;
    }
    // Refused asynchronously: the order settles as failed with the store's own
    // code and reason, which the webhook and the sync cron persist onto the row.
    // Zinc sends the reason as a sentence and the code beside it (PM-558); a
    // generic "unknown" here would mean the adapter lost the reason.
    const state = await settle(placedId);
    expect(state.status).toBe('order_failed');
    expect(state.error).toEqual({
      code: 'max_price_exceeded',
      message: expect.stringMatching(/price/i),
    });
  });

  it('searches a retailer’s catalogue and returns listings with a price and a page', async (t) => {
    if (!apiKey) return t.skip(skipReason ?? 'no sandbox key');
    const listings = await searchZincProducts(
      'nitrile gloves',
      'amazon',
      { apiKey: apiKey },
      {
        orgId: 'contract-test-org',
      },
    );
    expect(Array.isArray(listings)).toBe(true);
    for (const listing of listings) {
      expect(listing.title.length).toBeGreaterThan(0);
      expect(Number.isInteger(listing.priceCents)).toBe(true);
      expect(listing.priceCents).toBeGreaterThan(0);
      expect(listing.url).toMatch(/^https?:\/\//);
    }
  });

  // Compare stores' live price (PM-538). Only these two stores carry a product
  // id Zinc's offers read accepts (`hasLiveOffers`).
  it.for(['amazon', 'walmart'] as const)(
    'reads %s per-seller offers in the shape the live price reads',
    async (retailer, t) => {
      if (!apiKey) return t.skip(skipReason ?? 'no sandbox key');
      const productId = await firstProductId(retailer);
      if (!productId) {
        notice(`SKIPPED ${retailer} offers — the catalogue search returned no product id.`);
        return t.skip(`no ${retailer} product id to read`);
      }

      const raw = await zincRequest<{ status?: string; offers?: RawOffer[] }>(
        `/products/${encodeURIComponent(productId)}/offers?${new URLSearchParams({ retailer }).toString()}`,
        { method: 'GET', apiKey: apiKey },
      );
      expect(raw.status).toBe('completed');
      expect(Array.isArray(raw.offers)).toBe(true);
      expect(raw.offers!.length).toBeGreaterThan(0);
      for (const offer of raw.offers!) {
        expect(typeof offer.available).toBe('boolean');
        if (offer.available !== true) continue;
        // An offer the mapper can pick: every field it reads, under its name.
        expect(typeof offer.price).toBe('number');
        expect(typeof offer.condition).toBe('string');
        expect(Array.isArray(offer.shipping_options)).toBe(true);
        for (const option of offer.shipping_options!) {
          expect(typeof option.price).toBe('number');
          // Zinc leaves the delivery estimate out of some options (seen on a
          // Walmart offer, 2026-09-24); the mapper then shows no arrival rather
          // than guess. When it is there, it must be a number of days.
          const maxDays = option.delivery_days?.max;
          expect(
            maxDays == null || typeof maxDays === 'number',
            `delivery_days.max: ${String(maxDays)}`,
          ).toBe(true);
        }
      }

      const live = await getZincProductOffers(productId, retailer, { apiKey: apiKey }, meter);
      expect(live).not.toBeNull();
      if (live?.available) {
        expect(Number.isInteger(live.priceCents)).toBe(true);
        expect(live.priceCents).toBeGreaterThan(0);
      }
    },
  );
});
