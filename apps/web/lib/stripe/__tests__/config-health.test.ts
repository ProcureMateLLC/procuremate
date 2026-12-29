import { describe, it, expect, vi, beforeEach } from 'vitest';
import type Stripe from 'stripe';

const h = vi.hoisted(() => ({ loggerError: vi.fn() }));
vi.mock('@/lib/logger', () => ({
  logger: { error: h.loggerError, warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import {
  canonicalWebhookUrl,
  checkPriceRoles,
  checkStripeConfig,
  checkWebhookEndpointCoverage,
} from '../config-health';
import { HANDLED_STRIPE_EVENT_TYPES } from '../webhook-health';

const URL = 'https://www.procuremateai.com/api/stripe/webhook';

function endpoint(over: Partial<Stripe.WebhookEndpoint>): Stripe.WebhookEndpoint {
  return {
    id: 'we_1',
    url: URL,
    status: 'enabled',
    enabled_events: [...HANDLED_STRIPE_EVENT_TYPES],
    ...over,
  } as Stripe.WebhookEndpoint;
}

function price(over: Partial<Stripe.Price>): Stripe.Price {
  return {
    id: 'price_x',
    active: true,
    nickname: null,
    metadata: {},
    unit_amount: 25000,
    currency: 'usd',
    type: 'recurring',
    billing_scheme: 'per_unit',
    transform_quantity: null,
    recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
    ...over,
  } as Stripe.Price;
}

beforeEach(() => vi.clearAllMocks());

describe('checkWebhookEndpointCoverage', () => {
  it('is clean when the endpoint sends every handled type', () => {
    expect(checkWebhookEndpointCoverage([endpoint({})], URL)).toEqual([]);
  });

  it('names the handled types the live endpoint is NOT sending (the 2026-08 checkout.session gap)', () => {
    const missingCheckout = HANDLED_STRIPE_EVENT_TYPES.filter((t) => !t.startsWith('checkout.'));
    const findings = checkWebhookEndpointCoverage(
      [endpoint({ enabled_events: missingCheckout })],
      URL,
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]?.code).toBe('webhook_events_missing');
    expect(findings[0]?.detail?.missing).toEqual([
      'checkout.session.completed',
      'checkout.session.async_payment_succeeded',
    ]);
  });

  it('accepts wildcard subscriptions ("*" and "checkout.*") as coverage', () => {
    expect(checkWebhookEndpointCoverage([endpoint({ enabled_events: ['*'] })], URL)).toEqual([]);
    const withPrefix = [
      ...HANDLED_STRIPE_EVENT_TYPES.filter((t) => !t.startsWith('checkout.')),
      'checkout.*',
    ];
    expect(checkWebhookEndpointCoverage([endpoint({ enabled_events: withPrefix })], URL)).toEqual(
      [],
    );
  });

  it('flags a missing endpoint and a disabled endpoint distinctly (and ignores other URLs)', () => {
    const other = endpoint({ id: 'we_other', url: 'https://staging.example.com/hook' });
    expect(checkWebhookEndpointCoverage([other], URL)[0]?.code).toBe('webhook_endpoint_missing');
    expect(
      checkWebhookEndpointCoverage([other, endpoint({ status: 'disabled' })], URL)[0]?.code,
    ).toBe('webhook_endpoint_disabled');
  });

  it('matches the endpoint by host (www-insensitive) + path, not the exact string', () => {
    // Dashboard registered on the apex, env var on www (or vice versa), or a
    // trailing slash — spelling, not drift. Must NOT report every 6h.
    const apex = endpoint({ url: 'https://procuremateai.com/api/stripe/webhook' });
    expect(checkWebhookEndpointCoverage([apex], URL)).toEqual([]);
    expect(checkWebhookEndpointCoverage([endpoint({})], `${URL}/`)).toEqual([]);
    expect(
      checkWebhookEndpointCoverage([apex], 'https://WWW.ProcureMateAI.com/api/stripe/webhook/'),
    ).toEqual([]);
    // A different path is still a different endpoint.
    expect(
      checkWebhookEndpointCoverage(
        [endpoint({ url: 'https://www.procuremateai.com/api/hook' })],
        URL,
      )[0]?.code,
    ).toBe('webhook_endpoint_missing');
    expect(canonicalWebhookUrl('not a url')).toBeNull();
  });

  it('unions the event lists when two enabled endpoints share the URL', () => {
    const half = Math.floor(HANDLED_STRIPE_EVENT_TYPES.length / 2);
    const a = endpoint({ id: 'we_a', enabled_events: HANDLED_STRIPE_EVENT_TYPES.slice(0, half) });
    const b = endpoint({ id: 'we_b', enabled_events: HANDLED_STRIPE_EVENT_TYPES.slice(half) });
    expect(checkWebhookEndpointCoverage([a, b], URL)).toEqual([]);
  });
});

const starter = price({ id: 'price_starter', metadata: { pm_purpose: 'starter_plan' } });
const pro = price({ id: 'price_pro', unit_amount: 50000, metadata: { pm_purpose: 'pro_plan' } });
const camera = price({
  id: 'price_camera',
  unit_amount: 10000,
  metadata: { pm_purpose: 'camera_addon' },
});
const config = {
  webhookUrl: URL,
  starterPriceId: 'price_starter',
  proPriceId: 'price_pro',
  cameraPriceId: 'price_camera',
};

describe('checkPriceRoles', () => {
  it('accepts the exact Starter, Pro, and camera catalog', () => {
    expect(checkPriceRoles({ starter, pro, camera })).toEqual([]);
  });

  it('flags swapped plan Prices by purpose and actual charge', () => {
    const findings = checkPriceRoles({ starter: pro, pro: starter, camera });
    expect(findings.filter((f) => f.code === 'price_role_mismatch')).toHaveLength(2);
    expect(findings.filter((f) => f.code === 'price_billing_mismatch')).toHaveLength(2);
  });

  it('flags a retired building add-on even when it has the Starter amount', () => {
    const findings = checkPriceRoles({
      starter: price({ metadata: { pm_purpose: 'location_addon' } }),
      pro,
      camera,
    });
    expect(findings.map((f) => f.code)).toEqual(['price_role_mismatch']);
  });

  it('flags a Price with no role metadata and an archived Price', () => {
    const findings = checkPriceRoles({ starter: price({ active: false }), pro, camera });
    expect(findings.map((f) => f.code).sort()).toEqual(['price_inactive', 'price_role_mismatch']);
  });

  it.each<Partial<Stripe.Price>>([
    { unit_amount: 50000 },
    { unit_amount: null },
    { currency: 'eur' },
    { type: 'one_time', recurring: null },
    { recurring: { ...starter.recurring!, interval: 'year' } },
    { recurring: { ...starter.recurring!, interval_count: 2 } },
    { recurring: { ...starter.recurring!, usage_type: 'metered' } },
    { billing_scheme: 'tiered' },
    { transform_quantity: { divide_by: 2, round: 'up' } },
  ])('rejects a tagged Starter Price with a different billing contract: %o', (override) => {
    expect(checkPriceRoles({ starter: { ...starter, ...override }, pro, camera })).toEqual([
      expect.objectContaining({
        code: 'price_billing_mismatch',
        detail: expect.objectContaining({ role: 'starter' }),
      }),
    ]);
  });

  it('rejects a camera add-on priced like the retired $250 location add-on', () => {
    expect(checkPriceRoles({ starter, pro, camera: { ...camera, unit_amount: 25000 } })).toEqual([
      expect.objectContaining({
        code: 'price_billing_mismatch',
        detail: expect.objectContaining({ role: 'camera' }),
      }),
    ]);
  });
});

function stripeStub(
  overrides: { endpoints?: Stripe.WebhookEndpoint[]; retrieve?: ReturnType<typeof vi.fn> } = {},
) {
  return {
    webhookEndpoints: {
      list: vi.fn().mockResolvedValue({ data: overrides.endpoints ?? [endpoint({})] }),
    },
    prices: {
      retrieve:
        overrides.retrieve ??
        vi
          .fn()
          .mockResolvedValueOnce(starter)
          .mockResolvedValueOnce(pro)
          .mockResolvedValueOnce(camera),
    },
  } as unknown as Stripe;
}

describe('checkStripeConfig', () => {
  it('reads all three prices and logs every finding', async () => {
    const retrieve = vi
      .fn()
      .mockResolvedValueOnce({ ...starter, active: false })
      .mockResolvedValueOnce({ ...pro, unit_amount: 25000 })
      .mockResolvedValueOnce(camera);
    const findings = await checkStripeConfig(
      stripeStub({
        endpoints: [endpoint({ enabled_events: ['invoice.paid'] })],
        retrieve,
      }),
      config,
    );
    expect(retrieve.mock.calls).toEqual([['price_starter'], ['price_pro'], ['price_camera']]);
    expect(findings.map((f) => f.code)).toEqual([
      'webhook_events_missing',
      'price_inactive',
      'price_billing_mismatch',
    ]);
    expect(h.loggerError).toHaveBeenCalledTimes(3);
  });

  it('reports an unretrievable Price and still checks the other prices', async () => {
    const retrieve = vi
      .fn()
      .mockRejectedValueOnce(new Error('No such price: price_starter'))
      .mockResolvedValueOnce({ ...pro, active: false })
      .mockResolvedValueOnce(camera);
    const findings = await checkStripeConfig(stripeStub({ retrieve }), config);
    expect(findings.map((f) => f.code).sort()).toEqual(['price_inactive', 'price_unretrievable']);
    expect(findings.find((f) => f.code === 'price_unretrievable')?.detail).toMatchObject({
      role: 'starter',
      priceId: 'price_starter',
    });
    expect(h.loggerError).toHaveBeenCalledTimes(2);
  });

  it('is silent when everything matches', async () => {
    expect(await checkStripeConfig(stripeStub(), config)).toEqual([]);
    expect(h.loggerError).not.toHaveBeenCalled();
  });

  it('identifies a malformed Price env value', async () => {
    const findings = await checkStripeConfig(stripeStub(), {
      ...config,
      starterPriceId: 'STRIPE_PRICE_STARTER=price_example',
    });
    expect(findings).toContainEqual(
      expect.objectContaining({
        code: 'price_malformed',
        detail: expect.objectContaining({ role: 'starter' }),
      }),
    );
    expect(h.loggerError).toHaveBeenCalledWith(
      expect.stringMatching(/not a Price id/),
      expect.objectContaining({ code: 'price_malformed' }),
    );
  });
});
