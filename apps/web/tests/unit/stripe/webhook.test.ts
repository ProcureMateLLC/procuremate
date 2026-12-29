import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

// Hoisted so the vi.mock factories (which run at import time, before top-level
// const initialization) can reference these safely.
const h = vi.hoisted(() => ({
  constructEvent: vi.fn(),
  custUpdate: vi.fn(),
  custRetrieve: vi.fn(),
  chargeRetrieve: vi.fn(),
  pmList: vi.fn(),
  entitlementRpc: vi.fn(),
  stripeSubUpdate: vi.fn(),
  stripeSubResume: vi.fn(),
  invoicePay: vi.fn(),
  invoiceListLineItems: vi.fn(),
  loggerError: vi.fn(),
  loggerWarn: vi.fn(),
  sendBillingEmail: vi.fn(),
  eventInsert: vi.fn(),
  eventSelectMaybe: vi.fn(), // stripe_events .select('processed_at')…maybeSingle()
  eventUpdate: vi.fn(),
  subUpsert: vi.fn(),
  stripeSubCancel: vi.fn(),
  stripeSubList: vi.fn(),
  stripeSubRetrieve: vi.fn(),
  subDelete: vi.fn(),
  subListRows: [] as Array<{ stripe_subscription_id: string }>,
  subSelectMaybe: vi.fn(), // subscriptions .select()…maybeSingle()
  orgUpdate: vi.fn(), // organizations .update(payload).eq() terminal
  orgSelectMaybe: vi.fn(), // organizations .select()…maybeSingle()
  orgUpdatePayloads: [] as Array<Record<string, unknown>>,
  orgRecoverRows: [] as Array<{ id: string }>, // rows returned by the recovery compare-and-set
  subUpsertPayloads: [] as Array<Record<string, unknown>>,
  creditInsert: vi.fn(),
  creditInsertPayloads: [] as Array<Record<string, unknown>>,
}));

vi.mock('@/lib/stripe/client', () => ({
  STRIPE_PRICES: {
    starter: () => 'price_base',
    pro: () => 'price_pro',
    camera: () => 'price_camera',
  },
  getStripe: () => ({
    webhooks: { constructEvent: h.constructEvent },
    customers: { update: h.custUpdate, retrieve: h.custRetrieve },
    charges: { retrieve: h.chargeRetrieve },
    paymentMethods: { list: h.pmList },
    subscriptions: {
      update: h.stripeSubUpdate,
      resume: h.stripeSubResume,
      cancel: h.stripeSubCancel,
      list: h.stripeSubList,
      retrieve: h.stripeSubRetrieve,
    },
    invoices: {
      pay: h.invoicePay,
      listLineItems: h.invoiceListLineItems,
      list: () => Promise.resolve({ data: [] }),
      voidInvoice: () => Promise.resolve({}),
    },
  }),
}));

vi.mock('@/lib/logger', () => ({
  logger: { error: h.loggerError, warn: h.loggerWarn, info: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/lib/billing/notify', () => ({ sendBillingEmail: h.sendBillingEmail }));

vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: () => ({
    rpc: h.entitlementRpc,
    from: (table: string) => {
      if (table === 'stripe_events') {
        const sel: Record<string, unknown> = {};
        sel.eq = () => sel;
        sel.maybeSingle = h.eventSelectMaybe;
        return {
          insert: h.eventInsert,
          select: () => sel,
          update: () => ({ eq: h.eventUpdate }),
        };
      }
      if (table === 'subscriptions') {
        const chain: Record<string, unknown> = {};
        chain.eq = () => chain;
        chain.order = () => chain;
        chain.limit = () => chain;
        chain.maybeSingle = h.subSelectMaybe;
        chain.then = (resolve: (v: unknown) => void) => resolve({ data: h.subListRows });
        return {
          select: () => chain,
          delete: () => ({ eq: h.subDelete }),
          upsert: (payload: Record<string, unknown>) => {
            h.subUpsertPayloads.push(payload);
            return h.subUpsert(payload);
          },
        };
      }
      if (table === 'ai_credit_purchase') {
        return {
          insert: (payload: Record<string, unknown>) => {
            h.creditInsertPayloads.push(payload);
            return h.creditInsert(payload);
          },
        };
      }
      if (table === 'organizations') {
        const chain: Record<string, unknown> = {};
        chain.eq = () => chain;
        chain.maybeSingle = h.orgSelectMaybe;
        return {
          update: (payload: Record<string, unknown>) => {
            h.orgUpdatePayloads.push(payload);
            // .eq() must be BOTH awaitable (plain update path) and chainable into
            // .eq('billing_status').select() (the recovery compare-and-set path).
            const eqObj = {
              eq: () => ({
                select: () => Promise.resolve({ data: h.orgRecoverRows, error: null }),
              }),
              then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
                Promise.resolve(h.orgUpdate()).then(resolve, reject),
            };
            return { eq: () => eqObj };
          },
          select: () => chain,
          delete: () => ({ eq: h.subDelete }),
        };
      }
      throw new Error(`unexpected table ${table}`);
    },
  }),
}));

import { POST } from '@/app/api/stripe/webhook/route';

function mockReq(body: string, sig: string) {
  return {
    headers: new Headers({ 'stripe-signature': sig }),
    text: async () => body,
  } as unknown as NextRequest;
}

function subEvent(type: string, object: Record<string, unknown>) {
  return { id: 'evt_1', type, data: { object } };
}

function invoiceObject() {
  return {
    id: 'in_1',
    customer: 'cus_1',
    parent: { type: 'subscription_details', subscription_details: { subscription: 'sub_1' } },
  };
}

function invoiceSubscription(overrides: Record<string, unknown> = {}) {
  return {
    id: 'sub_1',
    customer: 'cus_1',
    status: 'active',
    created: 1,
    metadata: { organization_id: 'org_1' },
    latest_invoice: 'in_1',
    items: { data: [{ price: { id: 'price_base' }, quantity: 1 }] },
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  h.orgUpdatePayloads.length = 0;
  h.orgRecoverRows = [];
  h.subUpsertPayloads.length = 0;
  h.creditInsertPayloads.length = 0;
  h.creditInsert.mockResolvedValue({ error: null });
  h.entitlementRpc.mockResolvedValue({ error: null });
  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test';
  process.env.STRIPE_PRICE_STARTER = 'price_base';
  // Sensible defaults: writes succeed, lookups find nothing.
  h.eventInsert.mockResolvedValue({ error: null });
  h.eventSelectMaybe.mockResolvedValue({ data: { processed_at: null }, error: null });
  h.eventUpdate.mockResolvedValue({ error: null });
  h.subUpsert.mockResolvedValue({ error: null });
  h.orgUpdate.mockResolvedValue({ error: null });
  h.subSelectMaybe.mockResolvedValue({ data: null });
  h.subListRows = [];
  h.stripeSubCancel.mockResolvedValue({});
  h.subDelete.mockResolvedValue({ error: null });
  h.stripeSubList.mockResolvedValue({ data: [], has_more: false });
  // checkout.session.completed carries the sub id only; the apply retrieves it.
  h.stripeSubRetrieve.mockImplementation((id: string) =>
    Promise.resolve({
      id,
      created: 2,
      customer: 'cus_1',
      status: 'trialing',
      cancel_at_period_end: false,
      default_payment_method: 'pm_checkout',
      metadata: { organization_id: 'org_1' },
      items: { data: [{ price: { id: 'price_base' }, quantity: 1 }] },
      ...(h.constructEvent.mock.results.at(-1)?.value?.type?.startsWith('customer.subscription.')
        ? h.constructEvent.mock.results.at(-1)?.value.data.object
        : {}),
    }),
  );
  h.orgSelectMaybe.mockResolvedValue({ data: null });
  h.custUpdate.mockResolvedValue({});
  h.stripeSubUpdate.mockResolvedValue({ status: 'active' }); // not paused by default
  h.stripeSubResume.mockResolvedValue({ latest_invoice: 'in_1' });
  h.invoicePay.mockResolvedValue({ status: 'paid' });
  h.invoiceListLineItems.mockReset();
  h.custRetrieve.mockResolvedValue({ invoice_settings: { default_payment_method: null } });
  h.chargeRetrieve.mockResolvedValue({ customer: 'cus_1' });
  h.pmList.mockResolvedValue({ data: [] });
});

describe('Stripe webhook', () => {
  it('rejects requests without a valid signature (and logs it for observability)', async () => {
    h.constructEvent.mockImplementationOnce(() => {
      throw new Error('bad sig');
    });
    const res = await POST(mockReq('{}', 'sig'));
    expect(res.status).toBe(400);
    // A wrong secret makes EVERY delivery fail here; without this log the desync is
    // invisible (the 2026-06-10 prod outage). Logger is the only Sentry mirror.
    expect(h.loggerError).toHaveBeenCalled();
  });

  it('returns 200 and skips processing on an already-processed duplicate event', async () => {
    h.constructEvent.mockReturnValueOnce(
      subEvent('customer.subscription.updated', {
        id: 'sub_1',
        metadata: {},
        items: { data: [] },
        cancel_at_period_end: false,
        status: 'active',
        customer: 'cus_1',
      }),
    );
    h.eventInsert.mockResolvedValueOnce({
      error: { message: 'duplicate key value', code: '23505' },
    });
    // Duplicate AND already finished → skip.
    h.eventSelectMaybe.mockResolvedValueOnce({
      data: { processed_at: '2026-01-01T00:00:00Z' },
      error: null,
    });
    const res = await POST(mockReq('{}', 'sig'));
    expect(res.status).toBe(200);
    expect(h.subUpsertPayloads).toHaveLength(0);
  });

  it('REPROCESSES a duplicate event that was never finished (processed_at null)', async () => {
    // A prior attempt inserted the row then threw before marking processed_at. A
    // Stripe retry must re-run the handler, not silently drop the event.
    h.constructEvent.mockReturnValueOnce(
      subEvent('customer.subscription.updated', {
        id: 'sub_1',
        status: 'active',
        customer: 'cus_1',
        metadata: { organization_id: 'org_1' },
        cancel_at_period_end: false,
        items: { data: [{ price: { id: 'price_base' }, quantity: 1 }] },
        ...(h.constructEvent.mock.results.at(-1)?.value?.type?.startsWith('customer.subscription.')
          ? h.constructEvent.mock.results.at(-1)?.value.data.object
          : {}),
      }),
    );
    h.eventInsert.mockResolvedValueOnce({
      error: { message: 'duplicate key value', code: '23505' },
    });
    h.eventSelectMaybe.mockResolvedValueOnce({ data: { processed_at: null }, error: null });
    const res = await POST(mockReq('{}', 'sig'));
    expect(res.status).toBe(200);
    expect(h.subUpsertPayloads).toHaveLength(1); // reprocessed
    expect(h.orgUpdatePayloads[0]).toEqual({ billing_status: 'active' });
  });

  it('returns a generic 500 (never the raw DB error) when the idempotency insert fails', async () => {
    h.constructEvent.mockReturnValueOnce(
      subEvent('customer.subscription.updated', {
        id: 'sub_1',
        metadata: {},
        items: { data: [] },
        cancel_at_period_end: false,
        status: 'active',
        customer: 'cus_1',
      }),
    );
    // A non-duplicate insert error (transient DB failure). The raw message must
    // NOT be echoed back to the caller — only logged.
    h.eventInsert.mockResolvedValueOnce({
      error: { message: 'connection to db 10.0.0.5 failed', code: '08006' },
    });
    const res = await POST(mockReq('{}', 'sig'));
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).toBe('internal error');
    expect(text).not.toContain('10.0.0.5');
    expect(h.subUpsertPayloads).toHaveLength(0); // never processed
    expect(h.loggerError).toHaveBeenCalled();
  });

  it('returns a generic 500 (never the raw error) when event processing throws', async () => {
    h.constructEvent.mockReturnValueOnce(
      subEvent('customer.subscription.updated', {
        id: 'sub_1',
        status: 'active',
        customer: 'cus_1',
        metadata: { organization_id: 'org_1' },
        cancel_at_period_end: false,
        items: { data: [{ price: { id: 'price_base' }, quantity: 1 }] },
        ...(h.constructEvent.mock.results.at(-1)?.value?.type?.startsWith('customer.subscription.')
          ? h.constructEvent.mock.results.at(-1)?.value.data.object
          : {}),
      }),
    );
    // The processed_at update rejects → the outer catch handles it. Its message
    // must be logged, not returned to the caller.
    h.eventUpdate.mockRejectedValueOnce(new Error('secret internal detail xyz'));
    const res = await POST(mockReq('{}', 'sig'));
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).toBe('internal error');
    expect(text).not.toContain('secret internal detail');
    expect(h.loggerError).toHaveBeenCalled();
  });

  it('maps Stripe status → billing_status on customer.subscription.updated', async () => {
    h.constructEvent.mockReturnValueOnce(
      subEvent('customer.subscription.updated', {
        id: 'sub_1',
        status: 'active',
        customer: 'cus_1',
        metadata: { organization_id: 'org_1' },
        cancel_at_period_end: false,
        items: { data: [{ price: { id: 'price_base' }, quantity: 1 }] },
        ...(h.constructEvent.mock.results.at(-1)?.value?.type?.startsWith('customer.subscription.')
          ? h.constructEvent.mock.results.at(-1)?.value.data.object
          : {}),
      }),
    );
    const res = await POST(mockReq('{}', 'sig'));
    expect(res.status).toBe(200);
    expect(h.subUpsertPayloads[0]).toMatchObject({ status: 'active', organization_id: 'org_1' });
    expect(h.orgUpdatePayloads[0]).toEqual({ billing_status: 'active' });
  });

  it('maps paused → locked (trial lapsed, no card) and sends the paused email once', async () => {
    h.subSelectMaybe.mockResolvedValueOnce({
      data: { status: 'active', cancel_at_period_end: false },
    });
    h.constructEvent.mockReturnValueOnce(
      subEvent('customer.subscription.updated', {
        id: 'sub_1',
        status: 'paused',
        customer: 'cus_1',
        metadata: { organization_id: 'org_1' },
        cancel_at_period_end: false,
        items: { data: [{ price: { id: 'price_base' }, quantity: 1 }] },
        ...(h.constructEvent.mock.results.at(-1)?.value?.type?.startsWith('customer.subscription.')
          ? h.constructEvent.mock.results.at(-1)?.value.data.object
          : {}),
      }),
    );
    const res = await POST(mockReq('{}', 'sig'));
    expect(res.status).toBe(200);
    expect(h.orgUpdatePayloads[0]).toEqual({ billing_status: 'locked' });
    expect(h.sendBillingEmail).toHaveBeenCalledTimes(1);
  });

  // The nightly QA onboarding run hard-deletes its org while Stripe's
  // subscription events are still in flight. The FK violation is permanent —
  // no retry can ever succeed — so it must be a logged no-op 200, not a 500
  // that Stripe redelivers for three days.
  it('200s (no-op, marked processed) when the subscription upsert hits the org FK — org was deleted', async () => {
    h.subUpsert.mockResolvedValueOnce({
      error: {
        code: '23503',
        message:
          'insert or update on table "subscriptions" violates foreign key constraint "subscriptions_organization_id_fkey"',
      },
    });
    h.constructEvent.mockReturnValueOnce(
      subEvent('customer.subscription.created', {
        id: 'sub_gone',
        status: 'trialing',
        customer: 'cus_gone',
        metadata: { organization_id: 'org_deleted' },
        cancel_at_period_end: false,
        items: { data: [{ price: { id: 'price_base' }, quantity: 1 }] },
        ...(h.constructEvent.mock.results.at(-1)?.value?.type?.startsWith('customer.subscription.')
          ? h.constructEvent.mock.results.at(-1)?.value.data.object
          : {}),
      }),
    );
    const res = await POST(mockReq('{}', 'sig'));
    expect(res.status).toBe(200);
    expect(h.loggerWarn).toHaveBeenCalledWith(
      expect.stringMatching(/no longer exists/),
      expect.anything(),
    );
    // The rest of the handler must be skipped: no billing_status write, no email.
    expect(h.orgUpdatePayloads).toEqual([]);
    expect(h.sendBillingEmail).not.toHaveBeenCalled();
    // And the event is stamped processed so a redelivery skips it entirely.
    expect(h.eventUpdate).toHaveBeenCalled();
    expect(h.loggerError).not.toHaveBeenCalled();
  });

  it('maps unpaid → past_due', async () => {
    h.constructEvent.mockReturnValueOnce(
      subEvent('customer.subscription.updated', {
        id: 'sub_1',
        status: 'unpaid',
        customer: 'cus_1',
        metadata: { organization_id: 'org_1' },
        cancel_at_period_end: false,
        items: { data: [{ price: { id: 'price_base' }, quantity: 1 }] },
        ...(h.constructEvent.mock.results.at(-1)?.value?.type?.startsWith('customer.subscription.')
          ? h.constructEvent.mock.results.at(-1)?.value.data.object
          : {}),
      }),
    );
    await POST(mockReq('{}', 'sig'));
    expect(h.orgUpdatePayloads[0]).toEqual({ billing_status: 'past_due' });
  });

  it('500s (→ Stripe retries) on a failed billing_status write instead of marking the event done', async () => {
    h.orgUpdate.mockResolvedValueOnce({ error: { message: 'db down' } });
    h.constructEvent.mockReturnValueOnce(
      subEvent('customer.subscription.updated', {
        id: 'sub_1',
        status: 'active',
        customer: 'cus_1',
        metadata: { organization_id: 'org_1' },
        cancel_at_period_end: false,
        items: { data: [{ price: { id: 'price_base' }, quantity: 1 }] },
        ...(h.constructEvent.mock.results.at(-1)?.value?.type?.startsWith('customer.subscription.')
          ? h.constructEvent.mock.results.at(-1)?.value.data.object
          : {}),
      }),
    );
    const res = await POST(mockReq('{}', 'sig'));
    // A swallowed 200 here is a permanent, invisible Stripe↔DB desync; a 500 makes
    // Stripe redeliver, and the event is not stamped processed.
    expect(res.status).toBe(500);
    expect(h.loggerError).toHaveBeenCalled();
  });

  it('maps invoice.payment_failed → past_due', async () => {
    h.orgSelectMaybe.mockResolvedValueOnce({ data: { id: 'org_1' } });
    h.stripeSubRetrieve.mockResolvedValueOnce(invoiceSubscription({ status: 'past_due' }));
    h.constructEvent.mockReturnValueOnce({
      id: 'evt_pf',
      type: 'invoice.payment_failed',
      data: { object: invoiceObject() },
    });
    const res = await POST(mockReq('{}', 'sig'));
    expect(res.status).toBe(200);
    expect(h.orgUpdatePayloads[0]).toEqual({ billing_status: 'past_due' });
  });

  it.each(['invoice.paid', 'invoice.payment_failed'])(
    'ignores superseded, foreign and historical invoices on %s',
    async (type) => {
      for (const change of [
        { metadata: {} },
        { metadata: { organization_id: 'foreign_org' } },
        { customer: 'cus_foreign' },
        { latest_invoice: 'in_newer' },
        { status: 'canceled' },
        { status: 'incomplete_expired' },
      ]) {
        h.orgSelectMaybe.mockResolvedValue({ data: { id: 'org_1' }, error: null });
        h.stripeSubRetrieve.mockResolvedValueOnce(invoiceSubscription(change));
        h.constructEvent.mockReturnValueOnce(subEvent(type, invoiceObject()));
        expect((await POST(mockReq('{}', 'sig'))).status).toBe(200);
      }
      expect(h.subUpsert).not.toHaveBeenCalled();
      expect(h.entitlementRpc).not.toHaveBeenCalled();
      expect(h.orgUpdatePayloads).toEqual([]);
      expect(h.sendBillingEmail).not.toHaveBeenCalled();
    },
  );

  it('ignores non-subscription invoice payments', async () => {
    h.constructEvent.mockReturnValueOnce(
      subEvent('invoice.paid', { id: 'in_1', customer: 'cus_1', parent: null }),
    );
    expect((await POST(mockReq('{}', 'sig'))).status).toBe(200);
    expect(h.stripeSubRetrieve).not.toHaveBeenCalled();
    expect(h.orgUpdatePayloads).toEqual([]);
  });

  it('restores the current Pro allowance when an invoice is paid', async () => {
    h.orgSelectMaybe.mockResolvedValueOnce({ data: { id: 'org_1' }, error: null });
    h.stripeSubRetrieve.mockResolvedValueOnce(
      invoiceSubscription({
        status: 'active',
        items: { data: [{ price: { id: 'price_pro' }, quantity: 1 }] },
      }),
    );
    h.constructEvent.mockReturnValueOnce(subEvent('invoice.paid', invoiceObject()));
    expect((await POST(mockReq('{}', 'sig'))).status).toBe(200);
    expect(h.entitlementRpc).toHaveBeenCalledWith(
      'sync_billing_entitlements',
      expect.objectContaining({ p_plan: 'pro', p_extra_cameras: 0, p_organization_id: 'org_1' }),
    );
    expect(h.orgUpdatePayloads).toContainEqual({ billing_status: 'active' });
  });

  it('credits only the paid invoice lines, not 999 newly selected extras', async () => {
    const start = Math.floor(Date.now() / 1000) - 86_400;
    const end = start + 30 * 86_400;
    h.orgSelectMaybe.mockResolvedValueOnce({ data: { id: 'org_1' }, error: null });
    h.stripeSubRetrieve.mockResolvedValueOnce(
      invoiceSubscription({
        items: {
          data: [
            {
              price: { id: 'price_pro' },
              quantity: 1,
              current_period_start: start,
              current_period_end: end,
            },
            { price: { id: 'price_camera' }, quantity: 999 },
          ],
        },
      }),
    );
    h.invoiceListLineItems.mockReturnValue({
      async *[Symbol.asyncIterator]() {
        for (const [price, quantity] of [
          ['price_pro', 1],
          ['price_camera', 2],
        ]) {
          yield {
            amount: 50_000,
            currency: 'usd',
            quantity,
            period: { start, end },
            pricing: { price_details: { price } },
            parent: {
              type: 'subscription_item_details',
              subscription_item_details: {
                subscription: 'sub_1',
                proration: false,
              },
            },
          };
        }
      },
    });
    h.constructEvent.mockReturnValueOnce(
      subEvent('invoice.paid', {
        ...invoiceObject(),
        status: 'paid',
        currency: 'usd',
      }),
    );
    expect((await POST(mockReq('{}', 'sig'))).status).toBe(200);
    expect(h.entitlementRpc).toHaveBeenCalledWith(
      'sync_billing_entitlements',
      expect.objectContaining({ p_extra_cameras: 999 }),
    );
    expect(h.entitlementRpc).toHaveBeenCalledWith(
      'sync_paid_camera_credit',
      expect.objectContaining({
        p_organization_id: 'org_1',
        p_plan: 'pro',
        p_extra_cameras: 2,
        p_invoice_id: 'in_1',
        p_subscription_id: 'sub_1',
      }),
    );
  });

  it('does not grant camera credit from a payment-failed delivery', async () => {
    h.orgSelectMaybe.mockResolvedValueOnce({ data: { id: 'org_1' }, error: null });
    h.stripeSubRetrieve.mockResolvedValueOnce(invoiceSubscription({ status: 'active' }));
    h.constructEvent.mockReturnValueOnce(
      subEvent('invoice.payment_failed', {
        ...invoiceObject(),
        status: 'paid',
        currency: 'usd',
      }),
    );
    expect((await POST(mockReq('{}', 'sig'))).status).toBe(200);
    expect(h.invoiceListLineItems).not.toHaveBeenCalled();
    expect(h.entitlementRpc).not.toHaveBeenCalledWith('sync_paid_camera_credit', expect.anything());
  });

  it('does not mark a paid invoice processed if its line pagination fails', async () => {
    h.orgSelectMaybe.mockResolvedValueOnce({ data: { id: 'org_1' }, error: null });
    h.stripeSubRetrieve.mockResolvedValueOnce(invoiceSubscription());
    h.invoiceListLineItems.mockImplementation(() => {
      throw new Error('Stripe unavailable');
    });
    h.constructEvent.mockReturnValueOnce(
      subEvent('invoice.paid', {
        ...invoiceObject(),
        status: 'paid',
        currency: 'usd',
      }),
    );
    expect((await POST(mockReq('{}', 'sig'))).status).toBe(500);
    expect(h.eventUpdate).not.toHaveBeenCalled();
    expect(h.entitlementRpc).not.toHaveBeenCalledWith('sync_paid_camera_credit', expect.anything());
  });

  it('uses current Stripe state when an old failure arrives after recovery', async () => {
    h.orgSelectMaybe.mockResolvedValueOnce({ data: { id: 'org_1' }, error: null });
    h.stripeSubRetrieve.mockResolvedValueOnce(invoiceSubscription({ status: 'active' }));
    h.constructEvent.mockReturnValueOnce(subEvent('invoice.payment_failed', invoiceObject()));
    expect((await POST(mockReq('{}', 'sig'))).status).toBe(200);
    expect(h.orgUpdatePayloads).not.toContainEqual({ billing_status: 'past_due' });
    expect(h.orgUpdatePayloads).toContainEqual({ billing_status: 'active' });
    expect(h.sendBillingEmail).not.toHaveBeenCalled();
  });

  it('retries invoice processing if Stripe cannot verify the current subscription', async () => {
    h.stripeSubRetrieve.mockRejectedValueOnce(new Error('Stripe temporarily unavailable'));
    h.constructEvent.mockReturnValueOnce(subEvent('invoice.paid', invoiceObject()));
    expect((await POST(mockReq('{}', 'sig'))).status).toBe(500);
    expect(h.orgUpdatePayloads).toEqual([]);
    expect(h.eventUpdate).not.toHaveBeenCalled();
  });

  // --- C1: a trial-PAUSED sub must be resumed AND its invoice paid on card-add ---
  it('resumes a paused subscription and pays the resume invoice when a card is added', async () => {
    h.orgSelectMaybe.mockResolvedValueOnce({ data: { id: 'org_1', trial_ends_at: null } });
    h.subSelectMaybe.mockResolvedValueOnce({
      data: { stripe_subscription_id: 'sub_1', current_period_end: null },
    });
    h.stripeSubUpdate.mockResolvedValueOnce({ status: 'paused' }); // paused after trial lapse
    h.stripeSubResume.mockResolvedValueOnce({ latest_invoice: 'in_9' });
    h.constructEvent.mockReturnValueOnce({
      id: 'evt_si',
      type: 'setup_intent.succeeded',
      data: { object: { customer: 'cus_1', payment_method: 'pm_1' } },
    });
    const res = await POST(mockReq('{}', 'sig'));
    expect(res.status).toBe(200);
    expect(h.stripeSubUpdate).toHaveBeenCalledWith(
      'sub_1',
      expect.objectContaining({ default_payment_method: 'pm_1' }),
    );
    expect(h.stripeSubResume).toHaveBeenCalledWith(
      'sub_1',
      expect.objectContaining({ billing_cycle_anchor: 'now' }),
    );
    expect(h.invoicePay).toHaveBeenCalledWith('in_9', { payment_method: 'pm_1' });
  });

  // A card added DURING an active trial (status trialing) must NOT resume.
  it('does not resume when the subscription is still trialing on card-add', async () => {
    h.orgSelectMaybe.mockResolvedValueOnce({ data: { id: 'org_1', trial_ends_at: null } });
    h.subSelectMaybe.mockResolvedValueOnce({
      data: { stripe_subscription_id: 'sub_1', current_period_end: null },
    });
    h.stripeSubUpdate.mockResolvedValueOnce({ status: 'trialing' });
    h.constructEvent.mockReturnValueOnce({
      id: 'evt_si2',
      type: 'setup_intent.succeeded',
      data: { object: { customer: 'cus_1', payment_method: 'pm_1' } },
    });
    const res = await POST(mockReq('{}', 'sig'));
    expect(res.status).toBe(200);
    expect(h.stripeSubResume).not.toHaveBeenCalled();
    expect(h.invoicePay).not.toHaveBeenCalled();
  });

  // --- I2: don't nag for a card when one is already on file ---
  it('does NOT send the trial-ending email when a card is already on file', async () => {
    h.constructEvent.mockReturnValueOnce(
      subEvent('customer.subscription.trial_will_end', {
        id: 'sub_1',
        metadata: { organization_id: 'org_1' },
        default_payment_method: 'pm_1',
        trial_end: 1735689600,
      }),
    );
    const res = await POST(mockReq('{}', 'sig'));
    expect(res.status).toBe(200);
    expect(h.sendBillingEmail).not.toHaveBeenCalled();
  });

  it('sends the trial-ending email when no card is on file', async () => {
    h.constructEvent.mockReturnValueOnce(
      subEvent('customer.subscription.trial_will_end', {
        id: 'sub_1',
        metadata: { organization_id: 'org_1' },
        default_payment_method: null,
        trial_end: 1735689600,
      }),
    );
    await POST(mockReq('{}', 'sig'));
    expect(h.sendBillingEmail).toHaveBeenCalledTimes(1);
  });

  it('retries an unverified checkout without granting access or superseding another subscription', async () => {
    h.orgSelectMaybe.mockResolvedValue({ data: { id: 'org_1' } });
    const cardless = invoiceSubscription({
      id: 'sub_new',
      status: 'trialing',
      created: 2,
      default_payment_method: null,
      default_source: null,
      metadata: { organization_id: 'org_1', auto_renewal_consent_version: '2026-09-13' },
    });
    h.stripeSubRetrieve.mockResolvedValueOnce(cardless);
    h.stripeSubList.mockResolvedValueOnce({ data: [cardless], has_more: false });
    h.constructEvent.mockReturnValueOnce({
      id: 'evt_no_source',
      type: 'checkout.session.completed',
      data: { object: { mode: 'subscription', subscription: 'sub_new', customer: 'cus_1' } },
    });
    expect((await POST(mockReq('{}', 'sig'))).status).toBe(500);
    expect(h.orgUpdatePayloads).toEqual([]);
    expect(h.subUpsertPayloads).toEqual([]);
    expect(h.stripeSubCancel).not.toHaveBeenCalled();
  });

  it('subscription-checkout completion supersedes the old sub (metadata cleared before cancel) and keeps the new', async () => {
    h.orgSelectMaybe.mockResolvedValue({ data: { id: 'org_1' } });
    h.stripeSubList.mockResolvedValueOnce({
      data: [
        { ...invoiceSubscription({ status: 'trialing' }), id: 'sub_old', created: 1 },
        { ...invoiceSubscription({ status: 'trialing' }), id: 'sub_new', created: 2 },
      ],
      has_more: false,
    });
    h.constructEvent.mockReturnValueOnce({
      id: 'evt_cs',
      type: 'checkout.session.completed',
      data: { object: { mode: 'subscription', subscription: 'sub_new', customer: 'cus_1' } },
    });
    const res = await POST(mockReq('{}', 'sig'));
    expect(res.status).toBe(200);
    expect(h.orgUpdatePayloads).toContainEqual({ has_payment_method: true });
    expect(h.stripeSubUpdate).toHaveBeenCalledWith('sub_old', {
      metadata: { organization_id: '', superseded_organization_id: 'org_1' },
    });
    expect(h.stripeSubCancel).toHaveBeenCalledWith('sub_old');
    expect(h.stripeSubCancel).not.toHaveBeenCalledWith('sub_new');
    expect(h.subDelete).toHaveBeenCalled();
    expect(Number(h.stripeSubUpdate.mock.invocationCallOrder[0])).toBeLessThan(
      Number(h.stripeSubCancel.mock.invocationCallOrder[0]),
    );
    expect(h.entitlementRpc).toHaveBeenCalledWith(
      'sync_billing_entitlements',
      expect.objectContaining({ p_plan: 'starter', p_extra_cameras: 0 }),
    );
  });

  it('returns 500 (retryable) when syncing purchased plan entitlements fails', async () => {
    h.orgSelectMaybe.mockResolvedValue({ data: { id: 'org_1' } });
    h.stripeSubList.mockResolvedValueOnce({
      data: [{ ...invoiceSubscription({ status: 'trialing' }), id: 'sub_new', created: 2 }],
      has_more: false,
    });
    h.entitlementRpc.mockResolvedValueOnce({ error: { message: 'database unavailable' } });
    h.constructEvent.mockReturnValueOnce({
      id: 'evt_addonfail',
      type: 'checkout.session.completed',
      data: { object: { mode: 'subscription', subscription: 'sub_new', customer: 'cus_1' } },
    });
    const res = await POST(mockReq('{}', 'sig'));
    expect(res.status).toBe(500);
    expect(h.loggerError).toHaveBeenCalled();
  });

  // --- C2 finding 15: card removal clears the has_payment_method flag ---
  it('clears has_payment_method on payment_method.detached when no card remains', async () => {
    h.orgSelectMaybe.mockResolvedValueOnce({ data: { id: 'org_1' } });
    h.constructEvent.mockReturnValueOnce({
      id: 'evt_detach',
      type: 'payment_method.detached',
      data: { object: { id: 'pm_1', customer: null }, previous_attributes: { customer: 'cus_1' } },
    });
    const res = await POST(mockReq('{}', 'sig'));
    expect(res.status).toBe(200);
    expect(h.orgUpdatePayloads).toContainEqual({ has_payment_method: false });
  });

  it('keeps has_payment_method when a card still remains after detach (card swap)', async () => {
    h.custRetrieve.mockResolvedValueOnce({
      invoice_settings: { default_payment_method: 'pm_2' },
    });
    h.constructEvent.mockReturnValueOnce({
      id: 'evt_detach2',
      type: 'payment_method.detached',
      data: { object: { id: 'pm_1', customer: null }, previous_attributes: { customer: 'cus_1' } },
    });
    const res = await POST(mockReq('{}', 'sig'));
    expect(res.status).toBe(200);
    expect(h.orgUpdatePayloads).not.toContainEqual({ has_payment_method: false });
  });

  // --- C4 finding 19: recovery email fires once on the atomic past_due→active set ---
  it('sends the payment-recovered email when the atomic dunning→active set matches a row', async () => {
    // The compare-and-set update returns a row → this handler won the transition.
    h.orgRecoverRows = [{ id: 'org_1' }];
    h.constructEvent.mockReturnValueOnce(
      subEvent('customer.subscription.updated', {
        id: 'sub_1',
        status: 'active',
        customer: 'cus_1',
        metadata: { organization_id: 'org_1' },
        cancel_at_period_end: false,
        items: { data: [{ price: { id: 'price_base' }, quantity: 1 }] },
        ...(h.constructEvent.mock.results.at(-1)?.value?.type?.startsWith('customer.subscription.')
          ? h.constructEvent.mock.results.at(-1)?.value.data.object
          : {}),
      }),
    );
    const res = await POST(mockReq('{}', 'sig'));
    expect(res.status).toBe(200);
    expect(h.orgUpdatePayloads[0]).toEqual({ billing_status: 'active' });
    expect(h.sendBillingEmail).toHaveBeenCalledTimes(1);
  });

  it('does NOT send a recovery email when the atomic set matches no dunning row', async () => {
    // trialing→active conversion: no dunning row matched → no recovery email.
    h.orgRecoverRows = [];
    h.constructEvent.mockReturnValueOnce(
      subEvent('customer.subscription.updated', {
        id: 'sub_1',
        status: 'active',
        customer: 'cus_1',
        metadata: { organization_id: 'org_1' },
        cancel_at_period_end: false,
        items: { data: [{ price: { id: 'price_base' }, quantity: 1 }] },
        ...(h.constructEvent.mock.results.at(-1)?.value?.type?.startsWith('customer.subscription.')
          ? h.constructEvent.mock.results.at(-1)?.value.data.object
          : {}),
      }),
    );
    const res = await POST(mockReq('{}', 'sig'));
    expect(res.status).toBe(200);
    expect(h.sendBillingEmail).not.toHaveBeenCalled();
  });

  // --- C4 finding 20: no trial nag when our own has_payment_method flag is set ---
  it('does NOT send the trial-ending email when has_payment_method is true (customer-level card)', async () => {
    h.orgSelectMaybe.mockResolvedValueOnce({ data: { has_payment_method: true } });
    h.constructEvent.mockReturnValueOnce(
      subEvent('customer.subscription.trial_will_end', {
        id: 'sub_1',
        metadata: { organization_id: 'org_1' },
        default_payment_method: null,
        trial_end: 1735689600,
      }),
    );
    const res = await POST(mockReq('{}', 'sig'));
    expect(res.status).toBe(200);
    expect(h.sendBillingEmail).not.toHaveBeenCalled();
  });

  // --- C4 finding 25: reassurance email when a scheduled cancellation is reversed ---
  it('sends a reassurance email when cancel_at_period_end flips true → false', async () => {
    h.subSelectMaybe.mockResolvedValueOnce({
      data: { status: 'active', cancel_at_period_end: true },
    });
    h.constructEvent.mockReturnValueOnce(
      subEvent('customer.subscription.updated', {
        id: 'sub_1',
        status: 'active',
        customer: 'cus_1',
        metadata: { organization_id: 'org_1' },
        cancel_at_period_end: false,
        items: { data: [{ price: { id: 'price_base' }, quantity: 1 }] },
        ...(h.constructEvent.mock.results.at(-1)?.value?.type?.startsWith('customer.subscription.')
          ? h.constructEvent.mock.results.at(-1)?.value.data.object
          : {}),
      }),
    );
    const res = await POST(mockReq('{}', 'sig'));
    expect(res.status).toBe(200);
    expect(h.sendBillingEmail).toHaveBeenCalledTimes(1);
  });

  // --- C4 finding 26: SCA/3DS invoice → "confirm your payment" email ---
  it('emails a confirm-payment nudge on invoice.payment_action_required', async () => {
    h.constructEvent.mockReturnValueOnce({
      id: 'evt_sca',
      type: 'invoice.payment_action_required',
      data: { object: { customer: 'cus_1' } },
    });
    const res = await POST(mockReq('{}', 'sig'));
    expect(res.status).toBe(200);
    expect(h.sendBillingEmail).toHaveBeenCalledTimes(1);
  });

  // --- C4 finding 16: chargeback → alert + past_due ---
  it('alerts and moves the org to past_due on charge.dispute.created', async () => {
    h.orgSelectMaybe.mockResolvedValue({ data: { id: 'org_1' } });
    h.chargeRetrieve.mockResolvedValueOnce({ customer: 'cus_1' });
    h.constructEvent.mockReturnValueOnce({
      id: 'evt_dispute',
      type: 'charge.dispute.created',
      data: { object: { id: 'dp_1', charge: 'ch_1', amount: 25000, currency: 'usd' } },
    });
    const res = await POST(mockReq('{}', 'sig'));
    expect(res.status).toBe(200);
    expect(h.loggerError).toHaveBeenCalled(); // chargeback alert
    expect(h.orgUpdatePayloads).toContainEqual({ billing_status: 'past_due' });
  });

  it('is a no-op for a non-subscription (setup) checkout completion', async () => {
    h.orgSelectMaybe.mockResolvedValue({ data: { id: 'org_1' } });
    h.constructEvent.mockReturnValueOnce({
      id: 'evt_setup',
      type: 'checkout.session.completed',
      data: { object: { mode: 'setup', subscription: null, customer: 'cus_1' } },
    });
    const res = await POST(mockReq('{}', 'sig'));
    expect(res.status).toBe(200);
    expect(h.orgUpdatePayloads).not.toContainEqual({ has_payment_method: true });
    expect(h.stripeSubCancel).not.toHaveBeenCalled();
  });

  it('sets the card flag and cancels nothing for an org with no other subs', async () => {
    h.orgSelectMaybe.mockResolvedValue({ data: { id: 'org_1' } });
    h.stripeSubList.mockResolvedValueOnce({
      data: [invoiceSubscription({ id: 'sub_new', status: 'trialing', created: 2 })],
      has_more: false,
    });
    h.constructEvent.mockReturnValueOnce({
      id: 'evt_solo',
      type: 'checkout.session.completed',
      data: { object: { mode: 'subscription', subscription: 'sub_new', customer: 'cus_1' } },
    });
    const res = await POST(mockReq('{}', 'sig'));
    expect(res.status).toBe(200);
    expect(h.orgUpdatePayloads).toContainEqual({ has_payment_method: true });
    expect(h.stripeSubCancel).not.toHaveBeenCalled();
    expect(h.subDelete).not.toHaveBeenCalled();
  });

  it('500s (→ retry) and keeps the local row when the old sub is still LIVE after a failed cancel', async () => {
    h.orgSelectMaybe.mockResolvedValue({ data: { id: 'org_1' } });
    h.stripeSubList.mockResolvedValueOnce({
      data: [
        { id: 'sub_old', status: 'trialing' },
        { id: 'sub_new', status: 'trialing' },
      ],
    });
    h.stripeSubCancel.mockRejectedValueOnce(new Error('stripe down'));
    h.constructEvent.mockReturnValueOnce({
      id: 'evt_fail',
      type: 'checkout.session.completed',
      data: { object: { mode: 'subscription', subscription: 'sub_new', customer: 'cus_1' } },
    });
    const res = await POST(mockReq('{}', 'sig'));
    // A chargeable sub left standing is exactly what the double-bill guard exists
    // to prevent — the retry re-attempts the cancel.
    expect(res.status).toBe(500);
    expect(h.subDelete).not.toHaveBeenCalled();
    expect(h.loggerError).toHaveBeenCalled();
  });

  it('a late redelivery for an already-superseded subscription is ignored (200, nothing cancelled)', async () => {
    h.orgSelectMaybe.mockResolvedValue({ data: { id: 'org_1' } });
    h.stripeSubRetrieve.mockResolvedValueOnce({
      id: 'sub_old',
      customer: 'cus_1',
      status: 'canceled',
      cancel_at_period_end: false,
      items: { data: [] },
    });
    h.constructEvent.mockReturnValueOnce({
      id: 'evt_stale',
      type: 'checkout.session.completed',
      data: { object: { mode: 'subscription', subscription: 'sub_old', customer: 'cus_1' } },
    });
    const res = await POST(mockReq('{}', 'sig'));
    expect(res.status).toBe(200);
    expect(h.stripeSubList).not.toHaveBeenCalled();
    expect(h.stripeSubCancel).not.toHaveBeenCalled();
    expect(h.orgUpdatePayloads).toEqual([]);
    expect(h.loggerWarn).toHaveBeenCalledWith(
      expect.stringMatching(/superseded subscription/),
      expect.anything(),
    );
  });

  // --- C1 finding 5: cannot list subs to supersede → retryable 500, not a swallowed 200 ---
  it('returns 500 (retryable) when it cannot list subs to supersede', async () => {
    h.orgSelectMaybe.mockResolvedValue({ data: { id: 'org_1' } });
    h.stripeSubList.mockRejectedValueOnce(new Error('stripe down'));
    h.constructEvent.mockReturnValueOnce({
      id: 'evt_listfail',
      type: 'checkout.session.completed',
      data: { object: { mode: 'subscription', subscription: 'sub_new', customer: 'cus_1' } },
    });
    const res = await POST(mockReq('{}', 'sig'));
    expect(res.status).toBe(500);
    expect(h.stripeSubCancel).not.toHaveBeenCalled();
    expect(h.loggerError).toHaveBeenCalled();
  });

  // --- C1 finding 8: resume/pay failure on card-add → retryable 500, no false email ---
  it('returns 500 (retryable) and sends no card-added email when resume/pay fails', async () => {
    h.orgSelectMaybe.mockResolvedValueOnce({ data: { id: 'org_1', trial_ends_at: null } });
    h.subSelectMaybe.mockResolvedValueOnce({
      data: { stripe_subscription_id: 'sub_1', current_period_end: null },
    });
    h.stripeSubUpdate.mockResolvedValueOnce({ status: 'paused' });
    h.stripeSubResume.mockRejectedValueOnce(new Error('stripe blip'));
    h.constructEvent.mockReturnValueOnce({
      id: 'evt_resumefail',
      type: 'setup_intent.succeeded',
      data: { object: { customer: 'cus_1', payment_method: 'pm_1' } },
    });
    const res = await POST(mockReq('{}', 'sig'));
    expect(res.status).toBe(500);
    expect(h.loggerError).toHaveBeenCalled();
    expect(h.sendBillingEmail).not.toHaveBeenCalled();
  });
});

/** A payment-mode Checkout session carrying AI-credit metadata. */
function creditSession(over: Record<string, unknown> = {}) {
  return {
    id: 'cs_test_credit_1',
    mode: 'payment',
    payment_status: 'paid',
    metadata: {
      kind: 'ai_credit',
      organization_id: 'org-1',
      amount_micros: '25000000',
    },
    ...over,
  };
}

describe('Stripe webhook — AI credit purchases', () => {
  it('grants credit for a PAYMENT-mode session, proving the branch runs before the subscription guard', async () => {
    // handleCheckoutCompleted returns early for `mode !== 'subscription'`.
    // If the AI-credit branch were placed after that guard, every credit
    // session would be silently dropped — customer charged, nothing granted.
    // This test fails if the two blocks are ever reordered.
    h.constructEvent.mockReturnValueOnce(subEvent('checkout.session.completed', creditSession()));
    h.eventInsert.mockResolvedValueOnce({ error: null });

    const res = await POST(mockReq('{}', 'sig'));

    expect(res.status).toBe(200);
    expect(h.creditInsertPayloads).toEqual([
      {
        organization_id: 'org-1',
        amount_micros: 25_000_000,
        stripe_session_id: 'cs_test_credit_1',
      },
    ]);
  });

  it('grants on async_payment_succeeded, which ACH and Bacs settle through', async () => {
    // Delayed-notification methods complete Checkout as 'unpaid' and settle
    // later via this event. It used to fall through to the no-op default.
    h.constructEvent.mockReturnValueOnce(
      subEvent('checkout.session.async_payment_succeeded', creditSession()),
    );
    h.eventInsert.mockResolvedValueOnce({ error: null });

    const res = await POST(mockReq('{}', 'sig'));

    expect(res.status).toBe(200);
    expect(h.creditInsertPayloads).toHaveLength(1);
  });

  it('does NOT grant for a session that has not been paid', async () => {
    h.constructEvent.mockReturnValueOnce(
      subEvent('checkout.session.completed', creditSession({ payment_status: 'unpaid' })),
    );
    h.eventInsert.mockResolvedValueOnce({ error: null });

    const res = await POST(mockReq('{}', 'sig'));

    expect(res.status).toBe(200);
    expect(h.creditInsertPayloads).toHaveLength(0);
  });

  it('500s on unrecognised metadata so Stripe retries rather than losing a paid purchase', async () => {
    h.constructEvent.mockReturnValueOnce(
      subEvent(
        'checkout.session.completed',
        creditSession({
          metadata: { kind: 'ai_credit', organization_id: 'org-1', amount_micros: '7' },
        }),
      ),
    );
    h.eventInsert.mockResolvedValueOnce({ error: null });

    const res = await POST(mockReq('{}', 'sig'));

    // The customer has paid; swallowing this would keep their money.
    expect(res.status).toBe(500);
    expect(h.creditInsertPayloads).toHaveLength(0);
    expect(h.loggerError).toHaveBeenCalled();
  });

  it('treats a duplicate session as success — the other grant path won the race', async () => {
    h.creditInsert.mockResolvedValueOnce({ error: { code: '23505', message: 'duplicate key' } });
    h.constructEvent.mockReturnValueOnce(subEvent('checkout.session.completed', creditSession()));
    h.eventInsert.mockResolvedValueOnce({ error: null });

    const res = await POST(mockReq('{}', 'sig'));

    expect(res.status).toBe(200);
  });
});
