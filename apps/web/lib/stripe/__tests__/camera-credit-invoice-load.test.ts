import { afterEach, describe, expect, it, vi } from 'vitest';
import type Stripe from 'stripe';
import { logger } from '@/lib/logger';
import { syncPaidInvoiceCameraCredit } from '../camera-credit-invoice-load';

vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn() } }));

vi.mock('../plan-subscription', () => ({
  configuredPlanPrices: () => ({
    starter: 'price_starter',
    pro: 'price_pro',
    camera: 'price_camera',
  }),
}));

const start = 1_790_000_000;
const end = start + 30 * 86_400;
const invoice = {
  id: 'in_paid',
  status: 'paid',
  currency: 'usd',
  customer: 'cus_1',
  parent: { subscription_details: { subscription: 'sub_1' } },
  // Deliberately truncated: the loader must not use this array.
  lines: { has_more: true, data: [] },
} as unknown as Stripe.Invoice;
const subscription = {
  id: 'sub_1',
  status: 'active',
  customer: 'cus_1',
  trial_end: start - 1,
  items: { data: [{ current_period_start: start, current_period_end: end }] },
} as unknown as Stripe.Subscription;

function line(price: string, quantity: number): Stripe.InvoiceLineItem {
  return {
    amount: 50_000,
    currency: 'usd',
    quantity,
    period: { start, end },
    pricing: { price_details: { price } },
    parent: {
      type: 'subscription_item_details',
      subscription_item_details: { subscription: 'sub_1', proration: false },
    },
  } as Stripe.InvoiceLineItem;
}

function setup() {
  vi.useFakeTimers();
  vi.setSystemTime((start + 100) * 1000);
  const rpc = vi.fn().mockResolvedValue({ error: null });
  const visited = vi.fn();
  const listLineItems = vi.fn(() => ({
    async *[Symbol.asyncIterator]() {
      visited('page-1');
      yield await Promise.resolve(line('price_pro', 1));
      visited('page-2');
      yield await Promise.resolve(line('price_camera', 2));
    },
  }));
  const sb = { rpc } as unknown as Parameters<typeof syncPaidInvoiceCameraCredit>[0];
  const stripe = { invoices: { listLineItems } } as unknown as Stripe;
  return { rpc, visited, listLineItems, sb, stripe };
}

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('paid invoice camera credit loader', () => {
  it('consumes all Stripe line pages before writing the exact paid snapshot', async () => {
    const h = setup();
    await syncPaidInvoiceCameraCredit(h.sb, h.stripe, 'org_1', invoice, subscription);
    expect(h.visited.mock.calls).toEqual([['page-1'], ['page-2']]);
    expect(h.listLineItems).toHaveBeenCalledWith('in_paid', { limit: 100 });
    expect(h.rpc).toHaveBeenCalledExactlyOnceWith('sync_paid_camera_credit', {
      p_organization_id: 'org_1',
      p_subscription_id: 'sub_1',
      p_invoice_id: 'in_paid',
      p_plan: 'pro',
      p_extra_cameras: 2,
      p_period_start: new Date(start * 1000).toISOString(),
      p_period_end: new Date(end * 1000).toISOString(),
    });
  });

  it('does not fetch or award unpaid or trial invoices', async () => {
    const h = setup();
    await syncPaidInvoiceCameraCredit(
      h.sb,
      h.stripe,
      'org_1',
      { ...invoice, status: 'open' },
      subscription,
    );
    await syncPaidInvoiceCameraCredit(h.sb, h.stripe, 'org_1', invoice, {
      ...subscription,
      status: 'trialing',
    });
    expect(h.listLineItems).not.toHaveBeenCalled();
    expect(h.rpc).not.toHaveBeenCalled();
  });

  it('retries rather than recording an incomplete line listing as zero cameras', async () => {
    const h = setup();
    h.listLineItems.mockImplementation(() => ({
      async *[Symbol.asyncIterator]() {
        yield await Promise.resolve(line('price_pro', 1));
        throw new Error('next page unavailable');
      },
    }));
    await expect(
      syncPaidInvoiceCameraCredit(h.sb, h.stripe, 'org_1', invoice, subscription),
    ).rejects.toThrow('next page unavailable');
    expect(h.rpc).not.toHaveBeenCalled();
  });

  it('surfaces a failed snapshot write so the invoice event is retried', async () => {
    const h = setup();
    h.rpc.mockResolvedValueOnce({ error: { message: 'private database detail' } });
    await expect(
      syncPaidInvoiceCameraCredit(h.sb, h.stripe, 'org_1', invoice, subscription),
    ).rejects.toThrow('Could not synchronize paid camera credit');
  });

  it.each([null, 0, -1, 0.5])(
    'logs rejected camera quantity %s with safe context and leaves the event retryable',
    async (quantity) => {
      const h = setup();
      h.listLineItems.mockImplementation(() => ({
        async *[Symbol.asyncIterator]() {
          yield await Promise.resolve(line('price_pro', 1));
          yield await Promise.resolve({ ...line('price_camera', 2), quantity });
        },
      }));
      await expect(
        syncPaidInvoiceCameraCredit(h.sb, h.stripe, 'org_1', invoice, subscription),
      ).rejects.toThrow('Paid invoice contains an invalid camera quantity');
      expect(logger.error).toHaveBeenCalledExactlyOnceWith(
        'stripe webhook: paid camera credit invoice could not be parsed',
        { organizationId: 'org_1', invoiceId: 'in_paid', subscriptionId: 'sub_1' },
      );
      expect(h.rpc).not.toHaveBeenCalled();
    },
  );
});
