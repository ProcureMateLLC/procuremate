import { describe, it, expect, vi, beforeEach } from 'vitest';
import type Stripe from 'stripe';

const h = vi.hoisted(() => ({
  subList: vi.fn(),
  subRetrieve: vi.fn(),
  subUpdate: vi.fn(),
  subCancel: vi.fn(),
  customerRetrieve: vi.fn(),
  invList: vi.fn(),
  invVoid: vi.fn(),
  sendBillingEmail: vi.fn(),
  loggerError: vi.fn(),
  loggerWarn: vi.fn(),
  orgSelectMaybe: vi.fn(),
  orgUpdatePayloads: [] as Record<string, unknown>[],
  orgUpdateResult: { error: null as null | { message: string } },
  orgRecoverRows: [] as { id: string }[],
  subUpsertPayloads: [] as Record<string, unknown>[],
  subUpsertResult: { error: null as null | { message: string } },
  subDeleteIds: [] as string[],
}));

vi.mock('../client', () => ({
  STRIPE_PRICES: {
    starter: () => 'price_base',
    pro: () => 'price_pro',
    camera: () => 'price_camera',
  },
  getStripe: () => ({
    subscriptions: {
      list: h.subList,
      retrieve: h.subRetrieve,
      update: h.subUpdate,
      cancel: h.subCancel,
    },
    invoices: { list: h.invList, voidInvoice: h.invVoid },
    customers: { retrieve: h.customerRetrieve },
  }),
}));
vi.mock('@/lib/billing/notify', () => ({ sendBillingEmail: h.sendBillingEmail }));
vi.mock('@/lib/logger', () => ({
  logger: { error: h.loggerError, warn: h.loggerWarn, info: vi.fn(), debug: vi.fn() },
}));

import { applySubscriptionCheckout } from '../checkout-completed';

function sb() {
  return {
    rpc: () => Promise.resolve({ error: null }),
    from: (table: string) => {
      if (table === 'organizations') {
        const chain: Record<string, unknown> = {};
        chain.eq = () => chain;
        chain.maybeSingle = h.orgSelectMaybe;
        return {
          select: () => chain,
          update: (payload: Record<string, unknown>) => {
            h.orgUpdatePayloads.push(payload);
            // `.eq('id', …)` then either awaited (plain write) or `.eq('billing_status',
            // 'past_due').select()` (the recovery compare-and-set).
            const eqObj = {
              eq: () => ({
                select: () => Promise.resolve({ data: h.orgRecoverRows, error: null }),
              }),
              then: (resolve: (v: unknown) => unknown) => resolve(h.orgUpdateResult),
            };
            return { eq: () => eqObj };
          },
        };
      }
      if (table === 'subscriptions') {
        return {
          upsert: (payload: Record<string, unknown>) => {
            h.subUpsertPayloads.push(payload);
            return Promise.resolve(h.subUpsertResult);
          },
          delete: () => ({
            eq: (_col: string, id: string) => {
              h.subDeleteIds.push(id);
              return Promise.resolve({ error: null });
            },
          }),
        };
      }
      throw new Error(`unexpected table ${table}`);
    },
  } as never;
}

function subscription(overrides: Partial<Stripe.Subscription> = {}): Stripe.Subscription {
  return {
    id: 'sub_new',
    customer: 'cus_1',
    status: 'active',
    default_payment_method: 'pm_1',
    created: 200,
    metadata: { organization_id: 'org_1', billing_plan: 'starter', paid_camera_count: '0' },
    cancel_at_period_end: false,
    items: {
      data: [
        {
          price: { id: 'price_base' },
          quantity: 1,
          current_period_start: 1_700_000_000,
          current_period_end: 1_702_592_000,
        },
      ],
    },
    ...overrides,
  } as Stripe.Subscription;
}
const newSub = subscription();
const oldSub = subscription({ id: 'sub_old', status: 'trialing', created: 100 });
const args = { customerId: 'cus_1', subscriptionId: 'sub_new' };

function expectNoMutations() {
  expect(h.orgUpdatePayloads).toEqual([]);
  expect(h.subUpsertPayloads).toEqual([]);
  expect(h.subUpdate).not.toHaveBeenCalled();
  expect(h.subCancel).not.toHaveBeenCalled();
  expect(h.subDeleteIds).toEqual([]);
}

beforeEach(() => {
  vi.clearAllMocks();
  h.orgUpdatePayloads.length = 0;
  h.subUpsertPayloads.length = 0;
  h.subDeleteIds.length = 0;
  h.orgRecoverRows = [];
  h.orgUpdateResult = { error: null };
  h.subUpsertResult = { error: null };
  h.orgSelectMaybe.mockResolvedValue({ data: { id: 'org_1' }, error: null });
  h.subList.mockResolvedValue({ data: [newSub], has_more: false });
  h.subRetrieve.mockResolvedValue(newSub);
  h.subUpdate.mockResolvedValue({});
  h.subCancel.mockResolvedValue({});
  h.invList.mockResolvedValue({ data: [] });
  h.invVoid.mockResolvedValue({});
  h.customerRetrieve.mockResolvedValue({
    id: 'cus_1',
    invoice_settings: { default_payment_method: null },
  });
});

describe('applySubscriptionCheckout', () => {
  it('refuses a cardless trial with renewal-consent metadata before every mutation', async () => {
    const cardless = subscription({
      status: 'trialing',
      default_payment_method: null,
      default_source: null,
      metadata: {
        organization_id: 'org_1',
        auto_renewal_consent_version: '2026-09-13',
        billing_plan: 'pro',
        paid_camera_count: '999',
      },
    });
    h.subRetrieve.mockResolvedValue(cardless);
    h.subList.mockResolvedValue({ data: [cardless, oldSub], has_more: false });
    expect(await applySubscriptionCheckout(sb(), args)).toEqual({
      kind: 'payment_method_missing',
      organizationId: 'org_1',
    });
    expectNoMutations();
  });

  it('preserves a real trial Checkout whose payment source is on the customer', async () => {
    const cardTrial = subscription({ status: 'trialing', default_payment_method: null });
    h.subRetrieve.mockResolvedValue(cardTrial);
    h.subList.mockResolvedValue({ data: [cardTrial, oldSub], has_more: false });
    h.customerRetrieve.mockResolvedValue({
      id: 'cus_1',
      invoice_settings: { default_payment_method: 'pm_customer' },
    });
    expect((await applySubscriptionCheckout(sb(), args)).kind).toBe('applied');
    expect(h.orgUpdatePayloads).toContainEqual({ has_payment_method: true });
    expect(h.subCancel).toHaveBeenCalledWith('sub_old');
  });

  it('fails before mutations when Stripe cannot verify the customer payment source', async () => {
    h.subRetrieve.mockResolvedValue(subscription({ default_payment_method: null }));
    h.customerRetrieve.mockRejectedValue(new Error('Stripe unavailable'));
    await expect(applySubscriptionCheckout(sb(), args)).rejects.toThrow('Stripe unavailable');
    expectNoMutations();
  });
  it('retrieves fresh state, mirrors the chosen subscription, and cancels the old cardless trial', async () => {
    h.subList.mockResolvedValue({
      data: [oldSub, newSub, subscription({ id: 'sub_dead', status: 'canceled' })],
      has_more: false,
    });
    expect(await applySubscriptionCheckout(sb(), args)).toEqual({
      kind: 'applied',
      organizationId: 'org_1',
    });
    expect(h.subRetrieve).toHaveBeenCalledWith('sub_new');
    expect(h.orgUpdatePayloads).toContainEqual({ has_payment_method: true });
    expect(h.subUpsertPayloads[0]).toMatchObject({
      organization_id: 'org_1',
      stripe_subscription_id: 'sub_new',
      status: 'active',
      current_period_end: new Date(1_702_592_000 * 1000).toISOString(),
    });
    expect(h.orgUpdatePayloads).toContainEqual({ billing_status: 'active' });
    expect(h.subUpdate).toHaveBeenCalledWith('sub_old', {
      metadata: { organization_id: '', superseded_organization_id: 'org_1' },
    });
    expect(h.subCancel).toHaveBeenCalledExactlyOnceWith('sub_old');
    expect(h.subUpdate.mock.invocationCallOrder[0]).toBeLessThan(
      h.subCancel.mock.invocationCallOrder[0]!,
    );
    expect(h.subDeleteIds).toEqual(['sub_old']);
  });

  it('ignores an obsolete expanded snapshot and refuses the freshly canceled subscription', async () => {
    h.subRetrieve.mockResolvedValue(subscription({ status: 'canceled' }));
    const oldCallerArgs = { ...args, subscription: newSub };
    expect((await applySubscriptionCheckout(sb(), oldCallerArgs)).kind).toBe('stale_subscription');
    expect(h.subRetrieve).toHaveBeenCalledWith('sub_new');
    expectNoMutations();
  });

  it.each([
    'incomplete',
    'incomplete_expired',
    'unpaid',
    'past_due',
    'paused',
    'canceled',
  ] as const)('refuses %s before updating entitlements or superseding anything', async (status) => {
    h.subRetrieve.mockResolvedValue(subscription({ status }));
    expect(await applySubscriptionCheckout(sb(), args)).toEqual({
      kind: 'stale_subscription',
      organizationId: 'org_1',
      subscriptionStatus: status,
    });
    expectNoMutations();
    expect(h.subList).not.toHaveBeenCalled();
  });

  it('maps a trial-aligned checkout to trialing without claiming an active payment', async () => {
    h.subRetrieve.mockResolvedValue(subscription({ status: 'trialing' }));
    await applySubscriptionCheckout(sb(), args);
    expect(h.orgUpdatePayloads).toContainEqual({ billing_status: 'trialing' });
    expect(h.orgUpdatePayloads).not.toContainEqual({ billing_status: 'active' });
  });

  it.each<Partial<Stripe.Subscription>>([
    { customer: 'cus_other' },
    { metadata: { organization_id: 'org_other' } },
    { metadata: {} },
  ])(
    'refuses a fresh subscription without the correct customer/org association: %o',
    async (overrides) => {
      h.subRetrieve.mockResolvedValue(subscription(overrides));
      expect((await applySubscriptionCheckout(sb(), args)).kind).toBe('stale_subscription');
      expectNoMutations();
    },
  );

  it('refuses a paginated list before any writes even if the requested sub is on its first page', async () => {
    h.subList.mockResolvedValue({ data: [newSub], has_more: true });
    await expect(applySubscriptionCheckout(sb(), args)).rejects.toThrow(
      'subscription list is incomplete',
    );
    expectNoMutations();
  });

  it('refuses a list that does not contain the freshly retrieved subscription', async () => {
    h.subList.mockResolvedValue({ data: [], has_more: false });
    await expect(applySubscriptionCheckout(sb(), args)).rejects.toThrow(
      'current subscription missing',
    );
    expectNoMutations();
  });

  it('refuses a stale loser when a newer active subscription exists', async () => {
    h.subList.mockResolvedValue({
      data: [newSub, subscription({ id: 'sub_winner', created: 300 })],
      has_more: false,
    });
    expect((await applySubscriptionCheckout(sb(), args)).kind).toBe('stale_subscription');
    expectNoMutations();
  });

  it('refuses a cancellation observed by the later list even when retrieve saw active', async () => {
    h.subList.mockResolvedValue({ data: [subscription({ status: 'canceled' })], has_more: false });
    expect((await applySubscriptionCheckout(sb(), args)).kind).toBe('stale_subscription');
    expectNoMutations();
  });

  it('breaks same-second ties by id regardless of list order', async () => {
    const winner = subscription({ id: 'sub_z' });
    for (const data of [
      [newSub, winner],
      [winner, newSub],
    ]) {
      h.subList.mockResolvedValue({ data, has_more: false });
      expect((await applySubscriptionCheckout(sb(), args)).kind).toBe('stale_subscription');
      expectNoMutations();
    }
  });

  it('concurrent completions elect one winner and never cancel each other', async () => {
    const winner = subscription({ id: 'sub_z' });
    h.subList.mockResolvedValue({ data: [oldSub, newSub, winner], has_more: false });
    h.subRetrieve.mockImplementation((id: string) =>
      Promise.resolve(id === winner.id ? winner : newSub),
    );
    const outcomes = await Promise.all([
      applySubscriptionCheckout(sb(), args),
      applySubscriptionCheckout(sb(), { ...args, subscriptionId: winner.id }),
    ]);
    expect(outcomes.map((outcome) => outcome.kind)).toEqual(['stale_subscription', 'applied']);
    expect(h.subUpsertPayloads).toHaveLength(1);
    expect(h.subUpsertPayloads[0]?.stripe_subscription_id).toBe(winner.id);
    expect(h.subCancel).not.toHaveBeenCalledWith(winner.id);
    expect(h.subDeleteIds).toEqual(['sub_old', 'sub_new']);
  });

  it('leaves unrelated subscriptions and newer unsettled checkouts untouched', async () => {
    h.subList.mockResolvedValue({
      data: [
        newSub,
        subscription({
          id: 'sub_foreign_org',
          created: 100,
          metadata: { organization_id: 'org_other' },
        }),
        subscription({ id: 'sub_foreign_customer', customer: 'cus_other', created: 100 }),
        subscription({ id: 'sub_untagged', created: 100, metadata: {} }),
        subscription({ id: 'sub_pending', status: 'incomplete', created: 300 }),
      ],
      has_more: false,
    });
    expect((await applySubscriptionCheckout(sb(), args)).kind).toBe('applied');
    expect(h.subCancel).not.toHaveBeenCalled();
  });

  it('voids open invoices on an older superseded subscription after canceling it', async () => {
    h.subList.mockResolvedValue({
      data: [newSub, { ...oldSub, status: 'past_due' }],
      has_more: false,
    });
    h.invList.mockResolvedValue({ data: [{ id: 'in_open_1' }, { id: 'in_open_2' }] });
    await applySubscriptionCheckout(sb(), args);
    expect(h.invList).toHaveBeenCalledWith({ subscription: 'sub_old', status: 'open', limit: 20 });
    expect(h.invVoid).toHaveBeenCalledWith('in_open_1');
    expect(h.invVoid).toHaveBeenCalledWith('in_open_2');
    expect(h.subCancel.mock.invocationCallOrder[0]).toBeLessThan(
      h.invVoid.mock.invocationCallOrder[0]!,
    );
  });

  it('logs invoice cleanup failure without undoing a successful supersede', async () => {
    h.subList.mockResolvedValue({ data: [newSub, oldSub], has_more: false });
    h.invList.mockRejectedValue(new Error('invoices down'));
    expect((await applySubscriptionCheckout(sb(), args)).kind).toBe('applied');
    expect(h.subDeleteIds).toEqual(['sub_old']);
    expect(h.loggerError).toHaveBeenCalled();
  });

  it('sends one payment recovered email only when the atomic recovery update matches', async () => {
    h.orgRecoverRows = [{ id: 'org_1' }];
    await applySubscriptionCheckout(sb(), args);
    expect(h.sendBillingEmail).toHaveBeenCalledOnce();
  });

  it('does not send a recovered email for a trial-to-active transition', async () => {
    await applySubscriptionCheckout(sb(), args);
    expect(h.sendBillingEmail).not.toHaveBeenCalled();
  });

  it('reports an unresolved customer without touching Stripe', async () => {
    h.orgSelectMaybe.mockResolvedValue({ data: null, error: null });
    expect(await applySubscriptionCheckout(sb(), args)).toEqual({ kind: 'unresolved_customer' });
    expect(h.subRetrieve).not.toHaveBeenCalled();
    expectNoMutations();
  });

  it('fails when the org lookup fails', async () => {
    h.orgSelectMaybe.mockResolvedValue({ data: null, error: { message: 'db down' } });
    await expect(applySubscriptionCheckout(sb(), args)).rejects.toThrow('org lookup failed');
    expectNoMutations();
  });

  it('fails before writes if the customer list cannot be read', async () => {
    h.subList.mockRejectedValue(new Error('stripe down'));
    await expect(applySubscriptionCheckout(sb(), args)).rejects.toThrow('stripe down');
    expectNoMutations();
  });

  it('fails if the card flag cannot be written', async () => {
    h.orgUpdateResult = { error: { message: 'pool exhausted' } };
    await expect(applySubscriptionCheckout(sb(), args)).rejects.toThrow(
      'has_payment_method update failed',
    );
    expect(h.subCancel).not.toHaveBeenCalled();
  });

  it('fails if the subscription mirror cannot be written', async () => {
    h.subUpsertResult = { error: { message: 'constraint' } };
    await expect(applySubscriptionCheckout(sb(), args)).rejects.toThrow(
      'subscriptions upsert failed',
    );
    expect(h.subCancel).not.toHaveBeenCalled();
  });

  it('tolerates an old subscription already canceled by the other completion path', async () => {
    h.subList.mockResolvedValue({ data: [oldSub, newSub], has_more: false });
    h.subUpdate.mockRejectedValueOnce(new Error('already canceled'));
    h.subRetrieve.mockImplementation((id: string) =>
      Promise.resolve(id === 'sub_old' ? { ...oldSub, status: 'canceled' } : newSub),
    );
    expect((await applySubscriptionCheckout(sb(), args)).kind).toBe('applied');
    expect(h.subDeleteIds).toEqual(['sub_old']);
    expect(h.loggerError).not.toHaveBeenCalled();
  });

  it('preserves ownership across a failed cancel so the retry cancels the still-live old subscription', async () => {
    const retryOld = {
      ...oldSub,
      metadata: { organization_id: '', superseded_organization_id: 'org_1' },
    };
    h.subList.mockResolvedValue({ data: [retryOld, newSub], has_more: false });
    h.subCancel.mockRejectedValueOnce(new Error('cannot cancel'));
    h.subRetrieve.mockImplementation((id: string) =>
      Promise.resolve(id === 'sub_old' ? retryOld : newSub),
    );
    await expect(applySubscriptionCheckout(sb(), args)).rejects.toThrow('cannot cancel');
    expect(h.subDeleteIds).toEqual([]);
    await applySubscriptionCheckout(sb(), args);
    expect(h.subCancel).toHaveBeenCalledTimes(2);
    expect(h.subDeleteIds).toEqual(['sub_old']);
  });
});
