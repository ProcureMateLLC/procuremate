import { describe, it, expect, vi, beforeEach } from 'vitest';
import type Stripe from 'stripe';

const h = vi.hoisted(() => ({
  eventsList: vi.fn(),
  recordedIds: [] as string[],
  readError: null as { message: string } | null,
  loggerError: vi.fn(),
}));

vi.mock('@/lib/logger', () => ({
  logger: { error: h.loggerError, warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import { checkStripeWebhookHealth, HANDLED_STRIPE_EVENT_TYPES } from '../webhook-health';

const stripe = { events: { list: h.eventsList } } as unknown as Stripe;

/** sb stub: stripe_events.select('id').in('id', ids) resolves to the recorded rows. */
const sb = {
  from: () => ({
    select: () => ({
      in: () =>
        Promise.resolve(
          h.readError
            ? { data: null, error: h.readError }
            : { data: h.recordedIds.map((id) => ({ id })), error: null },
        ),
    }),
  }),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
} as any;

function ev(id: string, type: string) {
  return { id, type };
}

beforeEach(() => {
  vi.clearAllMocks();
  h.recordedIds = [];
  h.readError = null;
});

describe('checkStripeWebhookHealth', () => {
  it('reports healthy (no alert) when every handled event is recorded', async () => {
    h.eventsList.mockResolvedValue({
      data: [ev('evt_1', 'invoice.paid'), ev('evt_2', 'customer.subscription.updated')],
    });
    h.recordedIds = ['evt_1', 'evt_2'];
    const res = await checkStripeWebhookHealth(stripe, sb);
    expect(res).toEqual({ total: 2, recorded: 2, missing: 0, sampleMissing: [] });
    expect(h.loggerError).not.toHaveBeenCalled();
  });

  it('alerts when Stripe generated handled events we never recorded (webhook dead)', async () => {
    h.eventsList.mockResolvedValue({
      data: [ev('evt_1', 'invoice.paid'), ev('evt_2', 'invoice.payment_failed')],
    });
    h.recordedIds = []; // nothing landed in stripe_events → webhook broken
    const res = await checkStripeWebhookHealth(stripe, sb);
    expect(res.missing).toBe(2);
    expect(res.sampleMissing).toEqual(['evt_1', 'evt_2']);
    expect(h.loggerError).toHaveBeenCalled();
  });

  it('does NOT alert when the stripe_events read fails (no false outage)', async () => {
    h.eventsList.mockResolvedValue({
      data: [ev('evt_1', 'invoice.paid'), ev('evt_2', 'invoice.payment_failed')],
    });
    h.readError = { message: 'db blip' };
    const res = await checkStripeWebhookHealth(stripe, sb);
    expect(res.missing).toBe(0); // a DB blip must not look like a webhook outage
    // logged distinctly (not the outage message)
    expect(h.loggerError).toHaveBeenCalledWith(
      expect.stringContaining('could not read stripe_events'),
      expect.anything(),
    );
  });

  it('ignores unhandled event types (no false positive)', async () => {
    h.eventsList.mockResolvedValue({
      data: [ev('evt_x', 'radar.early_fraud_warning.created'), ev('evt_y', 'payout.paid')],
    });
    h.recordedIds = []; // these were never subscribed to, so absence is expected
    const res = await checkStripeWebhookHealth(stripe, sb);
    expect(res).toEqual({ total: 0, recorded: 0, missing: 0, sampleMissing: [] });
    expect(h.loggerError).not.toHaveBeenCalled();
  });

  it('queries Stripe with a delivery-lag upper bound (skips in-flight events)', async () => {
    h.eventsList.mockResolvedValue({ data: [] });
    await checkStripeWebhookHealth(stripe, sb, { windowSeconds: 3600, deliveryLagSeconds: 300 });
    const arg = h.eventsList.mock.calls[0]?.[0] as
      { created: { gte: number; lte: number } } | undefined;
    expect(arg).toBeDefined();
    expect(arg!.created.lte).toBeLessThan(arg!.created.gte + 3600);
    expect(arg!.created.lte).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) - 300 + 1);
  });

  it('keeps the handled-types list non-empty (must mirror the webhook switch)', () => {
    expect(HANDLED_STRIPE_EVENT_TYPES).toContain('checkout.session.completed');
    expect(HANDLED_STRIPE_EVENT_TYPES.length).toBeGreaterThanOrEqual(11);
  });
});
