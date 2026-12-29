import { test, expect } from '@playwright/test';
import Stripe from 'stripe';
import { STRIPE_API_VERSION } from '@/lib/stripe/client';
import { BILLING_PLANS } from '@/lib/billing/pricing';
import { buildTrialSubscriptionParams, TRIAL_DAYS } from '@/lib/stripe/subscription';
import { buildPlanUpdate } from '@/lib/stripe/plan-subscription';
import { currentStripeE2eGate } from '../helpers/stripe-test-mode';
import {
  TEST_PM,
  billingTestPrices,
  advanceDays,
  attachTestCard,
  createClockedCustomer,
  listInvoices,
  pollUntil,
  reapStaleClocks,
  teardownClocks,
  waitForSubscription,
} from '../helpers/stripe-clock';

/**
 * Stripe billing lifecycle: trial → first charge → renewal, plus a declined
 * card (PM-355).
 *
 * Billing is the flow we can least afford to break and the one nobody manually
 * re-tests. A test clock compresses the 60 days this takes in reality into a
 * few seconds of server-side replay.
 *
 * SCOPE, stated plainly. These specs verify the STRIPE side of the contract:
 * that the session/subscription parameters this app builds produce the intended
 * billing behaviour over time. They do not assert that our webhook updated
 * `organizations.billing_status`, because Stripe delivers test-mode webhooks to
 * whatever endpoint the Stripe account has configured — not to an ephemeral
 * preview deployment. Closing that last gap needs `stripe listen --forward-to`
 * running beside the app under test. The webhook
 * HANDLER itself is covered by unit tests, which run on every PR.
 */

const gate = currentStripeE2eGate();
test.skip(!gate.allowed, gate.allowed ? '' : gate.reason);

// One worker: test clocks are account-scoped and advancing several at once
// makes Stripe queue them, which reads as a timeout rather than contention.
test.describe.configure({ mode: 'serial' });

const STARTER_MONTHLY_USD = BILLING_PLANS.starter.monthlyUsd;

function stripe(): Stripe {
  return new Stripe(process.env.STRIPE_SECRET_KEY!, { apiVersion: STRIPE_API_VERSION });
}

/** A unique address per run so a leaked object can never collide with a new one. */
function e2eEmail(label: string): string {
  return `pm-e2e-${label}-${Date.now()}@procuremate-e2e.test`;
}

/** The recurring price under test, created once per run rather than assumed. */
async function basePrice(): Promise<string> {
  return (await billingTestPrices()).starter;
}

test.beforeAll(async () => {
  // A crashed earlier run leaks a clock that still fires billing events, which
  // surfaces later as an inexplicable failure somewhere else entirely.
  await reapStaleClocks();
});

test.afterAll(async () => {
  await teardownClocks();
});

test('trial converts to a paid charge when the trial ends', async () => {
  const priceId = await basePrice();
  const { clockId, customerId } = await createClockedCustomer({ email: e2eEmail('trial') });
  await attachTestCard(customerId, TEST_PM.success);

  const created = await stripe().subscriptions.create(
    buildTrialSubscriptionParams({ customerId, organizationId: 'e2e-trial', basePriceId: priceId }),
  );
  expect(created.status).toBe('trialing');

  // Nothing may be charged during the trial — the single most expensive thing
  // to get wrong, and invisible until a customer complains.
  await advanceDays(clockId, TRIAL_DAYS - 1);
  const midTrial = await stripe().subscriptions.retrieve(created.id);
  expect(midTrial.status).toBe('trialing');
  const midInvoices = await listInvoices(customerId);
  expect(midInvoices.filter((i) => (i.amount_paid ?? 0) > 0)).toHaveLength(0);

  // Past the trial edge: Stripe should finalise and pay the first invoice.
  await advanceDays(clockId, 3);
  const active = await waitForSubscription(customerId, (s) => s.status === 'active');
  expect(active.status).toBe('active');

  const paid = await pollUntil(
    async () => {
      const invoices = await listInvoices(customerId);
      return invoices.find((i) => i.status === 'paid' && (i.amount_paid ?? 0) > 0) ?? null;
    },
    { label: 'the first paid invoice after the trial' },
  );
  expect(paid.amount_paid).toBe(STARTER_MONTHLY_USD * 100);
});

test('renews for the same amount a month later', async () => {
  const priceId = await basePrice();
  const { clockId, customerId } = await createClockedCustomer({ email: e2eEmail('renewal') });
  await attachTestCard(customerId, TEST_PM.success);

  await stripe().subscriptions.create({
    ...buildTrialSubscriptionParams({
      customerId,
      organizationId: 'e2e-renewal',
      basePriceId: priceId,
    }),
    trial_period_days: undefined,
  });
  // No trial: the first invoice is immediate, so one month on there must be TWO.
  const first = await pollUntil(
    async () => {
      const paid = (await listInvoices(customerId)).filter((i) => i.status === 'paid');
      return paid.length >= 1 ? paid : null;
    },
    { label: 'the initial paid invoice' },
  );
  expect(first[0]?.amount_paid).toBe(STARTER_MONTHLY_USD * 100);

  await advanceDays(clockId, 32);

  const renewed = await pollUntil(
    async () => {
      const paid = (await listInvoices(customerId)).filter((i) => i.status === 'paid');
      return paid.length >= 2 ? paid : null;
    },
    { label: 'the renewal invoice' },
  );
  // Same amount, not a prorated or doubled one — a renewal that quietly changes
  // price is the kind of bug a customer finds before we do.
  expect(renewed.every((invoice) => invoice.amount_paid === STARTER_MONTHLY_USD * 100)).toBe(true);
  const sub = await waitForSubscription(customerId, (s) => s.status === 'active');
  expect(sub.status).toBe('active');
});

test('a declined card leaves the subscription unpaid rather than active', async () => {
  const priceId = await basePrice();
  const { clockId, customerId } = await createClockedCustomer({ email: e2eEmail('decline') });
  await attachTestCard(customerId, TEST_PM.declined);

  const created = await stripe().subscriptions.create(
    buildTrialSubscriptionParams({
      customerId,
      organizationId: 'e2e-decline',
      basePriceId: priceId,
    }),
  );

  await advanceDays(clockId, TRIAL_DAYS + 2);

  // Stripe retries a declined charge, so the subscription sits in past_due (or
  // unpaid/incomplete depending on the retry schedule). The assertion that
  // matters is the NEGATIVE one: it must never read as active on a card that
  // did not pay, because `active` is what unlocks the workspace.
  const settled = await pollUntil(
    async () => {
      const sub = await stripe().subscriptions.retrieve(created.id);
      return sub.status !== 'trialing' ? sub : null;
    },
    { label: 'the subscription to leave trialing after a declined charge' },
  );
  expect(settled.status).not.toBe('active');
  expect(['past_due', 'unpaid', 'incomplete', 'paused']).toContain(settled.status);

  const invoices = await listInvoices(customerId);
  expect(invoices.some((i) => i.status === 'paid' && (i.amount_paid ?? 0) > 0)).toBe(false);
});

test('a trial with no card pauses instead of charging', async () => {
  const priceId = await basePrice();
  const { clockId, customerId } = await createClockedCustomer({ email: e2eEmail('nocard') });
  // Deliberately no card — this is the signup path before anyone adds one.

  const created = await stripe().subscriptions.create(
    buildTrialSubscriptionParams({
      customerId,
      organizationId: 'e2e-no-card',
      basePriceId: priceId,
    }),
  );

  await advanceDays(clockId, TRIAL_DAYS + 2);

  const settled = await pollUntil(
    async () => {
      const sub = await stripe().subscriptions.retrieve(created.id);
      return sub.status !== 'trialing' ? sub : null;
    },
    { label: 'the cardless trial to end' },
  );
  // Pause, never charge. This is what makes a lapsed trial a locked workspace
  // rather than a surprise bill.
  expect(settled.status).toBe('paused');
  expect((await listInvoices(customerId)).some((i) => (i.amount_paid ?? 0) > 0)).toBe(false);
});

test('Pro charges exactly the plan plus explicitly selected extra cameras at trial end', async () => {
  const ids = await billingTestPrices();
  const { clockId, customerId } = await createClockedCustomer({ email: e2eEmail('pro-cameras') });
  await attachTestCard(customerId);
  const initial = await stripe().subscriptions.create(
    buildTrialSubscriptionParams({
      customerId,
      organizationId: 'e2e-pro',
      basePriceId: ids.starter,
    }),
  );
  await stripe().subscriptions.update(
    initial.id,
    buildPlanUpdate(initial, { plan: 'pro', extraCameras: 2 }, ids, {
      acceptedAt: new Date().toISOString(),
      version: 'e2e',
    }),
  );
  expect((await listInvoices(customerId)).some((invoice) => invoice.amount_paid > 0)).toBe(false);
  await advanceDays(clockId, TRIAL_DAYS + 2);
  const paid = await pollUntil(
    async () =>
      (await listInvoices(customerId)).find(
        (invoice) => invoice.status === 'paid' && invoice.amount_paid > 0,
      ) ?? null,
    { label: 'Pro with two additional cameras first invoice' },
  );
  expect(paid.amount_paid).toBe(70000);
  expect(paid.lines.data).toHaveLength(2);
});
