import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Stripe from 'stripe';
import { STRIPE_API_VERSION } from '@/lib/stripe/client';

/**
 * Stripe CONTRACT tests — the guard that a unit test cannot be.
 *
 * Every Stripe call the billing integration makes is sent to Stripe TEST mode
 * with the EXACT params production builds (the same pure builders, the same
 * helper functions), against the API version this repo's `stripe` package pins.
 * If Stripe retires or renames a parameter in a new API version, the SDK bump
 * that adopts it fails HERE, before it ships — not in a customer's checkout.
 *
 * Why this exists: on 2026-08-16 stripe-node 22.4 (API 2026-07-29.dahlia) rejected
 * `ui_mode: 'embedded'` (renamed `embedded_page`). The SDK type includes an open
 * string, so typecheck passed, the unit tests (mocked Stripe) passed, and every
 * checkout surface in production returned a raw error for ~2 days.
 *
 * Runs only with `STRIPE_TEST_SECRET_KEY` (a TEST-mode key — a live key is
 * refused). Creates its own products/prices (idempotent via lookup keys) and a
 * throwaway customer, and cancels/deletes what it created. Never touches
 * production keys, the DB, or a webhook.
 */

const KEY = process.env.STRIPE_TEST_SECRET_KEY;
const TEST_KEY_PREFIXES = ['sk_test_', 'rk_test_', 'rkcs_test_'];

// Refuse anything that could be a live key: `sk_live_`, or an unfamiliar prefix.
if (KEY && !TEST_KEY_PREFIXES.some((p) => KEY.startsWith(p))) {
  throw new Error(
    'STRIPE_TEST_SECRET_KEY must be a Stripe TEST-mode key (sk_test_/rk_test_/rkcs_test_).',
  );
}

const describeIfKey = KEY ? describe : describe.skip;

const STARTER_LOOKUP = 'pm_contract_starter_plan_v1';
const PRO_LOOKUP = 'pm_contract_pro_plan_v1';
const CAMERA_LOOKUP = 'pm_contract_camera_addon_v1';
const ORIGIN = 'https://www.procuremateai.com';
const ORG_ID = 'contract-test-org';
// The consent stamp the checkout route writes (PM-394); the builder requires it.
const CONSENT = { acceptedAt: '2026-01-01T00:00:00.000Z', version: 'contract-test' };

describeIfKey('Stripe contract (test mode)', () => {
  let stripe: Stripe;
  let basePriceId: string;
  let proPriceId: string;
  let cameraPriceId: string;
  let customerId: string;
  const createdSubscriptionIds: string[] = [];

  beforeAll(async () => {
    // The app's own client reads STRIPE_SECRET_KEY / STRIPE_PRICE_*; point them at
    // the sandbox so `getStripe()`-based helpers exercise the real thing.
    process.env.STRIPE_SECRET_KEY = KEY;
    stripe = new Stripe(KEY!, { apiVersion: STRIPE_API_VERSION });

    basePriceId = await ensurePrice(stripe, {
      lookupKey: STARTER_LOOKUP,
      productName: 'ProcureMate Starter (contract test)',
      purpose: 'starter_plan',
      unitAmount: 25000,
    });
    proPriceId = await ensurePrice(stripe, {
      lookupKey: PRO_LOOKUP,
      productName: 'ProcureMate Pro (contract test)',
      purpose: 'pro_plan',
      unitAmount: 50000,
    });
    cameraPriceId = await ensurePrice(stripe, {
      lookupKey: CAMERA_LOOKUP,
      productName: 'Additional camera (contract test)',
      purpose: 'camera_addon',
      unitAmount: 10000,
    });
    process.env.STRIPE_PRICE_STARTER = basePriceId;
    process.env.STRIPE_PRICE_PRO = proPriceId;
    process.env.STRIPE_PRICE_CAMERA = cameraPriceId;

    const customer = await stripe.customers.create({
      email: 'stripe-contract@procuremateai.com',
      name: 'Stripe contract test',
      metadata: { organization_id: ORG_ID, pm_contract_test: 'true' },
    });
    customerId = customer.id;
  });

  afterAll(async () => {
    if (!stripe) return;
    for (const id of createdSubscriptionIds) {
      await stripe.subscriptions.cancel(id).catch(() => undefined);
    }
    if (customerId) await stripe.customers.del(customerId).catch(() => undefined);
  });

  it('pins the API version this repo was verified against (bump = re-run this suite)', () => {
    // Stripe-node pins the API version per SDK release; when the dependabot bump
    // that changes it lands, this suite is the review. Recording it here makes
    // the change visible in the diff instead of implicit in package-lock.
    expect(Stripe.API_VERSION).toBe('2026-08-26.dahlia');
    expect(STRIPE_API_VERSION).toBe(Stripe.API_VERSION);
  });

  it('creates the signup free-trial subscription with the production params', async () => {
    const { buildTrialSubscriptionParams } = await import('@/lib/stripe/subscription');
    const sub = await stripe.subscriptions.create(
      buildTrialSubscriptionParams({ customerId, organizationId: ORG_ID, basePriceId }),
    );
    createdSubscriptionIds.push(sub.id);
    expect(sub.status).toBe('trialing');
    expect(sub.trial_settings?.end_behavior.missing_payment_method).toBe('pause');
    expect(sub.metadata.organization_id).toBe(ORG_ID);
    // The row shape the webhook + return path mirror locally reads the period
    // from the item — assert the field is really there on this API version.
    expect(sub.items.data[0]?.current_period_end).toEqual(expect.any(Number));
  });

  it('creates the "add a card" checkout in BOTH ui modes (embedded → client_secret, hosted → url)', async () => {
    const { buildTrialSubscriptionCheckoutParams } =
      await import('@/lib/stripe/subscription-checkout');
    const embedded = await stripe.checkout.sessions.create(
      buildTrialSubscriptionCheckoutParams({
        mode: 'embedded',
        customerId,
        organizationId: ORG_ID,
        basePriceId,
        trialDays: 12,
        origin: ORIGIN,
        consent: CONSENT,
      }),
    );
    expect(embedded.client_secret).toEqual(expect.stringMatching(/^cs_test_/));
    expect(embedded.ui_mode).toBe('embedded_page');
    expect(embedded.mode).toBe('subscription');
    expect(embedded.metadata?.organization_id).toBe(ORG_ID);

    const hosted = await stripe.checkout.sessions.create(
      buildTrialSubscriptionCheckoutParams({
        mode: 'hosted',
        customerId,
        organizationId: ORG_ID,
        basePriceId,
        trialDays: null, // trial over → charge now
        origin: ORIGIN,
        consent: CONSENT,
      }),
    );
    expect(hosted.url).toEqual(expect.stringMatching(/^https:\/\/checkout\.stripe\.com\//));
    expect(hosted.ui_mode).toBe('hosted_page');

    // Retrieve-with-expand is what /api/billing/confirm-checkout does on return.
    const again = await stripe.checkout.sessions.retrieve(embedded.id, {
      expand: ['subscription'],
    });
    expect(again.status).toBe('open');
    await stripe.checkout.sessions.expire(embedded.id);
    await stripe.checkout.sessions.expire(hosted.id);
  });

  it('opens the customer portal with the production params', async () => {
    // A portal needs a configuration; the dashboard default may not exist in a
    // fresh sandbox, so fall back to one we create. The app's own call passes only
    // customer + return_url — that shape is what's under test.
    const configs = await stripe.billingPortal.configurations.list({ limit: 1 });
    let configuration: string | undefined;
    if (configs.data.length === 0) {
      const created = await stripe.billingPortal.configurations.create({
        features: {
          payment_method_update: { enabled: true },
          invoice_history: { enabled: true },
        },
      });
      configuration = created.id;
    }
    const portal = await stripe.billingPortal.sessions.create({
      customer: customerId,
      return_url: `${ORIGIN}/settings?tab=billing`,
      ...(configuration ? { configuration } : {}),
    });
    expect(portal.url).toEqual(expect.stringMatching(/^https:\/\/billing\.stripe\.com\//));
  });

  it('creates exact Starter, Pro and Pro-with-cameras checkout totals', async () => {
    const { buildTrialSubscriptionCheckoutParams } =
      await import('@/lib/stripe/subscription-checkout');
    const { validatePlanPrices } = await import('@/lib/stripe/plan-subscription');
    for (const selection of [
      { plan: 'starter' as const, extraCameras: 0, expected: 25000 },
      { plan: 'pro' as const, extraCameras: 0, expected: 50000 },
      { plan: 'pro' as const, extraCameras: 2, expected: 70000 },
    ]) {
      const ids = await validatePlanPrices(stripe, selection);
      const session = await stripe.checkout.sessions.create(
        buildTrialSubscriptionCheckoutParams({
          mode: 'hosted',
          customerId,
          organizationId: ORG_ID,
          basePriceId: ids[selection.plan],
          plan: selection.plan,
          extraCameras: selection.extraCameras,
          cameraPriceId: ids.camera,
          trialDays: null,
          origin: ORIGIN,
          consent: CONSENT,
        }),
      );
      try {
        const lines = await stripe.checkout.sessions.listLineItems(session.id);
        expect(lines.data.reduce((total, line) => total + line.amount_total, 0)).toBe(
          selection.expected,
        );
        expect(lines.data).toHaveLength(selection.extraCameras > 0 ? 2 : 1);
        expect(lines.data.find((line) => line.price?.id === ids[selection.plan])?.quantity).toBe(1);
        expect(session.metadata).toMatchObject({
          billing_plan: selection.plan,
          paid_camera_count: String(selection.extraCameras),
        });
      } finally {
        await stripe.checkout.sessions.expire(session.id);
      }
    }
  });

  it('changes plans and camera quantities without an immediate charge or building fee', async () => {
    const { buildPlanUpdate, selectionFromSubscription } =
      await import('@/lib/stripe/plan-subscription');
    const ids = { starter: basePriceId, pro: proPriceId, camera: cameraPriceId };
    const pm = await stripe.paymentMethods.attach('pm_card_visa', { customer: customerId });
    let sub = await stripe.subscriptions.create({
      customer: customerId,
      items: [{ price: basePriceId, quantity: 1 }],
      default_payment_method: pm.id,
      metadata: { organization_id: ORG_ID, billing_plan: 'starter' },
    });
    createdSubscriptionIds.push(sub.id);
    const invoicesBefore = await stripe.invoices.list({ subscription: sub.id });
    const periodEnd = sub.items.data[0]!.current_period_end;
    for (const selection of [
      { plan: 'pro' as const, extraCameras: 2, expected: 70000 },
      { plan: 'pro' as const, extraCameras: 2, expected: 70000 },
      { plan: 'pro' as const, extraCameras: 0, expected: 50000 },
      { plan: 'starter' as const, extraCameras: 0, expected: 25000 },
    ]) {
      sub = await stripe.subscriptions.update(
        sub.id,
        buildPlanUpdate(sub, selection, ids, CONSENT),
      );
      expect(selectionFromSubscription(sub, ids)).toEqual({
        plan: selection.plan,
        extraCameras: selection.extraCameras,
      });
      expect(sub.items.data[0]!.current_period_end).toBe(periodEnd);
      const invoices = await stripe.invoices.list({ subscription: sub.id });
      expect(invoices.data.map((invoice) => invoice.id)).toEqual(
        invoicesBefore.data.map((invoice) => invoice.id),
      );
      const next = await stripe.invoices.createPreview({ subscription: sub.id });
      expect(next.amount_due).toBe(selection.expected);
      expect(
        next.lines.data.every((line) => !line.parent?.subscription_item_details?.proration),
      ).toBe(true);
      expect(
        sub.items.data.every((item) => [ids[selection.plan], ids.camera].includes(item.price.id)),
      ).toBe(true);
    }
  });

  it('parses paid recurring camera lines and ignores a later unpaid quantity selection', async () => {
    const { cameraCreditFromInvoice } = await import('@/lib/stripe/camera-credit-invoice');
    const { buildPlanUpdate } = await import('@/lib/stripe/plan-subscription');
    const prices = { starter: basePriceId, pro: proPriceId, camera: cameraPriceId };
    const pm = await stripe.paymentMethods.attach('pm_card_visa', { customer: customerId });
    const paid = await stripe.subscriptions.create({
      customer: customerId,
      items: [
        { price: proPriceId, quantity: 1 },
        { price: cameraPriceId, quantity: 2 },
      ],
      default_payment_method: pm.id,
      metadata: { organization_id: ORG_ID, billing_plan: 'pro' },
    });
    createdSubscriptionIds.push(paid.id);
    const invoiceId =
      typeof paid.latest_invoice === 'string' ? paid.latest_invoice : paid.latest_invoice?.id;
    expect(invoiceId).toBeTruthy();
    if (!invoiceId) throw new Error('Test subscription did not create an invoice');
    const invoice = await stripe.invoices.retrieve(invoiceId);
    expect(invoice.status).toBe('paid');
    const lines: Stripe.InvoiceLineItem[] = [];
    for await (const item of stripe.invoices.listLineItems(invoice.id, { limit: 100 }))
      lines.push(item);
    const expected = {
      plan: 'pro',
      extraCameras: 2,
      invoiceId,
      subscriptionId: paid.id,
    };
    expect(cameraCreditFromInvoice(invoice, lines, paid, prices)).toMatchObject(expected);

    const increased = await stripe.subscriptions.update(
      paid.id,
      buildPlanUpdate(paid, { plan: 'pro', extraCameras: 3 }, prices, CONSENT),
    );
    expect(cameraCreditFromInvoice(invoice, lines, increased, prices)).toMatchObject(expected);
    expect(
      (await stripe.invoices.list({ subscription: paid.id })).data.map((row) => row.id),
    ).toEqual([invoiceId]);
  });

  it('attaches a card and sets it default (the setup_intent.succeeded handler’s calls)', async () => {
    const pm = await stripe.paymentMethods.attach('pm_card_visa', { customer: customerId });
    await stripe.customers.update(customerId, {
      invoice_settings: { default_payment_method: pm.id },
    });
    const subId = createdSubscriptionIds[0]!;
    const updated = await stripe.subscriptions.update(subId, { default_payment_method: pm.id });
    expect(updated.default_payment_method).toBe(pm.id);

    // `loadDefaultCard`'s reads.
    const { loadDefaultCard } = await import('@/lib/stripe/payment-method');
    const card = await loadDefaultCard(customerId);
    expect(card).toMatchObject({ brand: 'visa', last4: '4242' });
  });

  it('applySubscriptionCheckout (the real one) supersedes the old sub: metadata clear → cancel → void, new sub kept', async () => {
    const { buildTrialSubscriptionParams } = await import('@/lib/stripe/subscription');
    const { applySubscriptionCheckout } = await import('@/lib/stripe/checkout-completed');
    const old = await stripe.subscriptions.create(
      buildTrialSubscriptionParams({ customerId, organizationId: ORG_ID, basePriceId }),
    );
    createdSubscriptionIds.push(old.id);
    const fresh = await stripe.subscriptions.create(
      buildTrialSubscriptionParams({ customerId, organizationId: ORG_ID, basePriceId }),
    );
    createdSubscriptionIds.push(fresh.id);

    // The DB side is stubbed (this suite never touches Supabase); every Stripe
    // call is the production function's own — so the params it sends cannot
    // drift from what this test proves valid.
    const writes: Record<string, unknown>[] = [];
    const sb = stubSupabase(writes);
    const outcome = await applySubscriptionCheckout(sb, {
      customerId,
      subscriptionId: fresh.id,
    });
    expect(outcome).toEqual({ kind: 'applied', organizationId: ORG_ID });
    expect(writes).toContainEqual({ has_payment_method: true });
    expect(writes).toContainEqual({ billing_status: 'trialing' });
    expect(writes).toContainEqual({
      rpc: 'sync_billing_entitlements',
      p_organization_id: ORG_ID,
      p_plan: 'starter',
      p_extra_cameras: 0,
      p_force: true,
    });

    const cancelled = await stripe.subscriptions.retrieve(old.id);
    expect(cancelled.status).toBe('canceled');
    expect(cancelled.metadata.organization_id ?? '').toBe('');
    const survivor = await stripe.subscriptions.retrieve(fresh.id);
    expect(survivor.status).toBe('trialing');
    const open = await stripe.invoices.list({ subscription: old.id, status: 'open', limit: 20 });
    expect(open.data).toEqual([]);

    // Replaying the OLD sub's checkout later must be refused, not re-applied
    // (the liveness guard) — the survivor stays live.
    const replay = await applySubscriptionCheckout(sb, {
      customerId,
      subscriptionId: old.id,
    });
    expect(replay.kind).toBe('stale_subscription');
    expect((await stripe.subscriptions.retrieve(fresh.id)).status).toBe('trialing');
  });

  // The two read-only monitors need account-level read scopes (`events`,
  // `webhook_endpoints`) that a claimable `rkcs_test_` sandbox key lacks. With a
  // real test-mode key (CI) they run; on a sandbox they are SKIPPED, visibly.
  it('lists events with the health cron’s filter (every handled type is a valid `types` value)', async (ctx) => {
    const { HANDLED_STRIPE_EVENT_TYPES } = await import('@/lib/stripe/webhook-health');
    const nowSec = Math.floor(Date.now() / 1000);
    try {
      const events = await stripe.events.list({
        limit: 5,
        types: [...HANDLED_STRIPE_EVENT_TYPES],
        created: { gte: nowSec - 3600, lte: nowSec },
      });
      expect(Array.isArray(events.data)).toBe(true);
    } catch (err) {
      if (isSandboxPermissionError(err)) ctx.skip();
      throw err;
    }
  });

  it('runs the config check against real endpoint + price shapes', async (ctx) => {
    const { checkStripeConfig } = await import('@/lib/stripe/config-health');
    try {
      const findings = await checkStripeConfig(stripe, {
        webhookUrl: `${ORIGIN}/api/stripe/webhook`,
        starterPriceId: basePriceId,
        proPriceId,
        cameraPriceId,
      });
      // The test account has no prod endpoint (expected); the price roles are correct.
      expect(findings.map((f) => f.code)).toEqual(['webhook_endpoint_missing']);
    } catch (err) {
      if (isSandboxPermissionError(err)) ctx.skip();
      throw err;
    }
  });
});

function isSandboxPermissionError(err: unknown): boolean {
  return (
    Boolean(KEY?.startsWith('rkcs_test_')) &&
    typeof err === 'object' &&
    err !== null &&
    (err as { type?: string }).type === 'StripePermissionError'
  );
}

/** Reuse only a price that matches the promised amount, cadence and role. */
async function ensurePrice(
  stripe: Stripe,
  args: { lookupKey: string; productName: string; purpose: string; unitAmount: number },
): Promise<string> {
  const existing = await stripe.prices.list({ lookup_keys: [args.lookupKey], limit: 1 });
  const found = existing.data[0];
  if (
    found?.active &&
    found.currency === 'usd' &&
    found.unit_amount === args.unitAmount &&
    found.recurring?.interval === 'month' &&
    found.recurring.interval_count === 1 &&
    found.metadata.pm_purpose === args.purpose
  )
    return found.id;
  const price = await stripe.prices.create({
    currency: 'usd',
    unit_amount: args.unitAmount,
    recurring: { interval: 'month' },
    lookup_key: args.lookupKey,
    transfer_lookup_key: true,
    product_data: { name: args.productName },
    metadata: { pm_purpose: args.purpose, pm_contract_test: 'true' },
  });
  return price.id;
}

/**
 * A Supabase stub for `applySubscriptionCheckout`: answers the org lookups and
 * accepts the writes (recorded), so only Stripe is real. Any building lookup
 * fails the test: buildings must never participate in subscription pricing.
 */
function stubSupabase(writes: Record<string, unknown>[]) {
  const thenable = (value: unknown) => ({
    then: (resolve: (v: unknown) => unknown) => resolve(value),
    eq: () => ({ select: () => Promise.resolve({ data: [], error: null }) }),
  });
  return {
    rpc: (name: string, args: Record<string, unknown>) => {
      if (name !== 'sync_billing_entitlements') throw new Error(`stub: unexpected RPC ${name}`);
      writes.push({ rpc: name, ...args });
      return Promise.resolve({ error: null });
    },
    from: (table: string) => {
      if (table === 'organizations') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: () =>
                Promise.resolve({
                  data: { id: ORG_ID },
                  error: null,
                }),
            }),
          }),
          update: (payload: Record<string, unknown>) => {
            writes.push(payload);
            return { eq: () => thenable({ error: null }) };
          },
        };
      }
      if (table === 'subscriptions') {
        return {
          upsert: () => Promise.resolve({ error: null }),
          delete: () => ({ eq: () => Promise.resolve({ error: null }) }),
        };
      }
      throw new Error(`stub: unexpected table ${table}`);
    },
  } as never;
}
