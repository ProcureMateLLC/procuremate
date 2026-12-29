import Stripe from 'stripe';
import { STRIPE_API_VERSION } from '@/lib/stripe/client';
import { currentStripeE2eGate } from './stripe-test-mode';
import type { PlanPriceIds } from '@/lib/stripe/plan-subscription';

let testPriceIds: PlanPriceIds | null = null;

/** Distinct test products with the same amounts and metadata production validates. */
export async function billingTestPrices(): Promise<PlanPriceIds> {
  if (testPriceIds) return testPriceIds;
  const s = stripe();
  async function priceFor(plan: 'starter' | 'pro' | 'camera', amount: number): Promise<string> {
    const existingId = process.env[`STRIPE_PRICE_${plan.toUpperCase()}`];
    const purpose = plan === 'camera' ? 'camera_addon' : `${plan}_plan`;
    const price = existingId
      ? await s.prices.retrieve(existingId)
      : await s.prices.create({
          currency: 'usd',
          unit_amount: amount,
          recurring: { interval: 'month' },
          product_data: { name: `ProcureMate ${plan} (E2E)` },
          metadata: { pm_purpose: purpose, pm_e2e_test: 'true' },
        });
    if (
      price.livemode ||
      !price.active ||
      price.currency !== 'usd' ||
      price.unit_amount !== amount ||
      price.recurring?.interval !== 'month' ||
      price.recurring.interval_count !== 1 ||
      price.metadata.pm_purpose !== purpose
    ) {
      throw new Error(`The ${plan} E2E price does not match the billing contract`);
    }
    return price.id;
  }
  testPriceIds = {
    starter: await priceFor('starter', 25000),
    pro: await priceFor('pro', 50000),
    camera: await priceFor('camera', 10000),
  };
  return testPriceIds;
}

/**
 * Stripe **test clock** harness for the billing lifecycle suite (PM-355).
 *
 * A trial → first charge → renewal cycle takes 60 days in real time. A test
 * clock compresses it into seconds: objects attached to the clock only
 * experience time when the clock is advanced, so the whole lifecycle is
 * deterministic instead of untestable.
 *
 * Everything here refuses to run unless `currentStripeE2eGate()` allows it, so
 * importing this module can never touch live billing — see stripe-test-mode.ts.
 *
 * TEARDOWN. Deleting a test clock deletes every customer and subscription
 * attached to it, so tracking the clocks is enough to clean up completely. This
 * matters more than usual: clocks persist across runs, count against an account
 * limit, and a leaked one from yesterday will happily fire webhooks into today's
 * assertions.
 */

let _stripe: Stripe | null = null;

function stripe(): Stripe {
  const gate = currentStripeE2eGate();
  if (!gate.allowed) {
    // A hard throw, not a skip. Reaching here means a spec called the harness
    // without checking the gate, and the failure must be loud rather than a
    // quiet no-op that reads as a pass.
    throw new Error(`Stripe E2E harness used while disallowed: ${gate.reason}`);
  }
  _stripe ??= new Stripe(process.env.STRIPE_SECRET_KEY!, { apiVersion: STRIPE_API_VERSION });
  return _stripe;
}

/** Every clock this process created, so teardown can delete all of them. */
const createdClocks = new Set<string>();

const DAY_SECONDS = 86_400;

/**
 * Stripe's published test payment methods. Using the shared tokens rather than
 * raw PANs keeps card data out of the repo entirely.
 */
export const TEST_PM = {
  /** 4242 4242 4242 4242 — succeeds. */
  success: 'pm_card_visa',
  /**
   * 4000 0000 0000 0341 — attaches to a Customer, then every charge fails.
   *
   * Not `pm_card_chargeDeclined` (4000 0000 0000 0002): Stripe refuses to attach
   * any card that simulates an issuer decline to a Customer at all, so that token
   * blew up in `attachTestCard` before a subscription ever existed and the
   * "declined card leaves the subscription unpaid" test had never once run.
   * `chargeCustomerFail` is the one token Stripe documents for exactly this
   * scenario — a saved card that stops paying.
   */
  declined: 'pm_card_chargeCustomerFail',
} as const;

export interface ClockedCustomer {
  clockId: string;
  customerId: string;
  /** The clock's current time, in unix seconds. */
  now: number;
}

/**
 * A frozen clock plus a customer living on it. `startAt` defaults to now; pass
 * an explicit time when a test needs a reproducible date.
 */
export async function createClockedCustomer(opts: {
  email: string;
  name?: string;
  startAt?: number;
}): Promise<ClockedCustomer> {
  const s = stripe();
  const frozenTime = opts.startAt ?? Math.floor(Date.now() / 1000);
  const clock = await s.testHelpers.testClocks.create({
    frozen_time: frozenTime,
    name: `pm-e2e ${opts.email}`,
  });
  createdClocks.add(clock.id);

  const customer = await s.customers.create({
    email: opts.email,
    name: opts.name ?? 'ProcureMate E2E',
    test_clock: clock.id,
  });
  return { clockId: clock.id, customerId: customer.id, now: frozenTime };
}

/** Attach a test card and make it the customer's default for invoices. */
export async function attachTestCard(
  customerId: string,
  paymentMethod: string = TEST_PM.success,
): Promise<string> {
  const s = stripe();
  const pm = await s.paymentMethods.attach(paymentMethod, { customer: customerId });
  await s.customers.update(customerId, {
    invoice_settings: { default_payment_method: pm.id },
  });
  return pm.id;
}

/**
 * Advance a clock and wait for Stripe to finish settling it.
 *
 * Advancing is asynchronous: Stripe replays every scheduled billing event and
 * the clock reports `advancing` until it is done. Asserting before it reaches
 * `ready` is the single biggest source of flake in a test-clock suite, so this
 * always waits.
 */
async function advanceClock(clockId: string, toUnixSeconds: number): Promise<number> {
  const s = stripe();
  await s.testHelpers.testClocks.advance(clockId, { frozen_time: toUnixSeconds });
  await pollUntil(
    async () => {
      const clock = await s.testHelpers.testClocks.retrieve(clockId);
      return clock.status === 'ready' ? clock : null;
    },
    { label: `test clock ${clockId} to finish advancing`, timeoutMs: 120_000 },
  );
  return toUnixSeconds;
}

/** Advance by whole days from the clock's current time. */
export async function advanceDays(clockId: string, days: number): Promise<number> {
  const clock = await stripe().testHelpers.testClocks.retrieve(clockId);
  return advanceClock(clockId, clock.frozen_time + days * DAY_SECONDS);
}

/**
 * Poll until `check` returns something non-null, with exponential backoff.
 *
 * Webhook delivery and clock advancement are both asynchronous, so a fixed
 * `waitForTimeout` is either flaky (too short) or slow (too long) — and usually
 * manages both on the same suite. Backoff stays responsive when the answer is
 * quick without hammering the API when it is not.
 */
export async function pollUntil<T>(
  check: () => Promise<T | null>,
  opts: { label: string; timeoutMs?: number; initialDelayMs?: number; maxDelayMs?: number } = {
    label: 'condition',
  },
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const maxDelayMs = opts.maxDelayMs ?? 5_000;
  let delay = opts.initialDelayMs ?? 250;
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;

  while (Date.now() < deadline) {
    try {
      const result = await check();
      if (result !== null && result !== undefined) return result;
    } catch (err) {
      // A transient 5xx from Stripe mid-poll should not end the wait; only the
      // deadline should. The last error is reported if we do time out, so a
      // genuine misconfiguration is not hidden behind "timed out".
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, delay));
    delay = Math.min(delay * 2, maxDelayMs);
  }

  const suffix = lastError instanceof Error ? ` Last error: ${lastError.message}` : '';
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${opts.label}.${suffix}`);
}

/** The customer's single subscription, once one exists. */
export async function waitForSubscription(
  customerId: string,
  predicate: (sub: Stripe.Subscription) => boolean = () => true,
): Promise<Stripe.Subscription> {
  const s = stripe();
  return pollUntil(
    async () => {
      const subs = await s.subscriptions.list({ customer: customerId, status: 'all', limit: 10 });
      return subs.data.find(predicate) ?? null;
    },
    { label: `a matching subscription for ${customerId}` },
  );
}

/** The customer's invoices, newest first. */
export async function listInvoices(customerId: string): Promise<Stripe.Invoice[]> {
  const { data } = await stripe().invoices.list({ customer: customerId, limit: 20 });
  return data;
}

/**
 * Delete every clock this process created, and with them their customers and
 * subscriptions.
 *
 * Never throws: a teardown failure must not turn a passing run red, and the
 * warning is enough to notice a leak. Safe to call more than once.
 */
export async function teardownClocks(): Promise<void> {
  const s = stripe();
  for (const clockId of [...createdClocks]) {
    try {
      await s.testHelpers.testClocks.del(clockId);
    } catch (err) {
      // eslint-disable-next-line no-console -- test harness, not app code
      console.warn(
        `[stripe-e2e] could not delete test clock ${clockId}:`,
        err instanceof Error ? err.message : err,
      );
    } finally {
      createdClocks.delete(clockId);
    }
  }
}

/**
 * Delete clocks left behind by an earlier run.
 *
 * Test clocks survive the process that made them, so a crashed run leaks one
 * that still fires billing events — which then shows up as an inexplicable
 * failure in an unrelated spec days later. Only touches clocks this suite named
 * and only ones old enough to belong to a finished run.
 */
export async function reapStaleClocks(olderThanMs = 2 * 60 * 60 * 1000): Promise<number> {
  const s = stripe();
  const cutoff = Math.floor((Date.now() - olderThanMs) / 1000);
  let reaped = 0;
  for await (const clock of s.testHelpers.testClocks.list({ limit: 100 })) {
    if (!clock.name?.startsWith('pm-e2e ')) continue;
    if (clock.created > cutoff) continue;
    try {
      await s.testHelpers.testClocks.del(clock.id);
      reaped += 1;
    } catch {
      // Another runner may have deleted it first; nothing to do.
    }
  }
  return reaped;
}
