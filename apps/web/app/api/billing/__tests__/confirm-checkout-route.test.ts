import { describe, it, expect, vi, beforeEach } from 'vitest';
import Stripe from 'stripe';

const getSession = vi.fn();
vi.mock('@/lib/auth/session', () => ({ getSession: () => getSession() }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  rateLimiters: { standard: {} },
}));

const orgMaybeSingle = vi.fn();
vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: () => ({
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: () => orgMaybeSingle() }) }) }),
  }),
}));

const sessionRetrieve = vi.fn();
const subscriptionsList = vi.fn();
vi.mock('@/lib/stripe/client', () => ({
  getStripe: () => ({
    checkout: { sessions: { retrieve: (...a: unknown[]) => sessionRetrieve(...a) } },
    subscriptions: { list: (...a: unknown[]) => subscriptionsList(...a) },
  }),
}));

const apply = vi.fn();
vi.mock('@/lib/stripe/checkout-completed', () => ({
  applySubscriptionCheckout: (...a: unknown[]) => apply(...a),
}));

vi.mock('@/lib/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import { POST } from '../confirm-checkout/route';

const ADMIN = {
  userId: 'u-1',
  organizationId: 'org_1',
  role: 'owner',
  email: 'a@b.co',
  organizationName: 'Acme',
};

function req(body: unknown = {}) {
  return { json: () => Promise.resolve(body), headers: new Headers() } as never;
}

const completeSession = {
  id: 'cs_1',
  mode: 'subscription',
  status: 'complete',
  customer: 'cus_1',
  metadata: { organization_id: 'org_1' },
  subscription: { id: 'sub_new', status: 'active', items: { data: [] } },
};

beforeEach(() => {
  vi.clearAllMocks();
  getSession.mockResolvedValue(ADMIN);
  orgMaybeSingle.mockResolvedValue({ data: { stripe_customer_id: 'cus_1' }, error: null });
  sessionRetrieve.mockResolvedValue(completeSession);
  subscriptionsList.mockResolvedValue({ data: [] });
  apply.mockResolvedValue({ kind: 'applied', organizationId: 'org_1' });
});

describe('POST /api/billing/confirm-checkout', () => {
  it('401s with no session and 403s for staff', async () => {
    getSession.mockResolvedValueOnce(null);
    expect((await POST(req({ session_id: 'cs_1' }))).status).toBe(401);
    getSession.mockResolvedValueOnce({ ...ADMIN, role: 'staff' });
    expect((await POST(req({ session_id: 'cs_1' }))).status).toBe(403);
    expect(sessionRetrieve).not.toHaveBeenCalled();
  });

  it('422s on a malformed session id (but NOT on an absent one — that recovers)', async () => {
    expect((await POST(req({ session_id: 'sub_123' }))).status).toBe(422);
    expect((await POST(req({ session_id: 42 }))).status).toBe(422);
    expect(sessionRetrieve).not.toHaveBeenCalled();
  });

  describe('recovery when the return URL carried no session id (PM-428)', () => {
    it('does not report applied when renewal consent exists but Stripe has no payment source', async () => {
      subscriptionsList.mockResolvedValueOnce({
        has_more: false,
        data: [
          {
            id: 'sub_signup',
            status: 'trialing',
            created: 100,
            customer: 'cus_1',
            metadata: { organization_id: 'org_1', auto_renewal_consent_version: '2026-09-13' },
          },
        ],
      });
      apply.mockResolvedValueOnce({ kind: 'payment_method_missing', organizationId: 'org_1' });
      const response = await POST(req({}));
      expect(response.status).toBe(202);
      expect(await response.json()).toMatchObject({ data: { applied: false, pending: true } });
    });

    it('does not recover the signup cardless trial as though a payment method was added', async () => {
      apply.mockResolvedValueOnce({ kind: 'payment_method_missing', organizationId: 'org_1' });
      subscriptionsList.mockResolvedValueOnce({
        data: [
          {
            id: 'sub_signup',
            status: 'trialing',
            created: 100,
            customer: 'cus_1',
            default_payment_method: null,
            default_source: null,
            metadata: { organization_id: 'org_1', billing_plan: 'starter' },
          },
        ],
        has_more: false,
      });
      expect((await POST(req({}))).status).toBe(202);
      expect(apply).toHaveBeenCalledWith(expect.anything(), {
        customerId: 'cus_1',
        subscriptionId: 'sub_signup',
      });
    });

    it.each([{ default_payment_method: 'pm_1' }, { default_source: 'card_1' }])(
      'recovers a trial with evidence of completed card setup: %o',
      async (evidence) => {
        subscriptionsList.mockResolvedValueOnce({
          data: [
            {
              id: 'sub_checkout',
              status: 'trialing',
              created: 100,
              customer: 'cus_1',
              metadata: { organization_id: 'org_1' },
              ...evidence,
            },
          ],
          has_more: false,
        });
        expect((await POST(req({}))).status).toBe(200);
        expect(apply).toHaveBeenCalledWith(expect.anything(), {
          customerId: 'cus_1',
          subscriptionId: 'sub_checkout',
        });
      },
    );

    it('refuses a truncated customer list before choosing or applying a subscription', async () => {
      subscriptionsList.mockResolvedValueOnce({ data: [], has_more: true });
      expect((await POST(req({}))).status).toBe(503);
      expect(apply).not.toHaveBeenCalled();
    });

    it('only considers settled subscriptions belonging to this organization and customer', async () => {
      subscriptionsList.mockResolvedValueOnce({
        data: [
          {
            id: 'sub_foreign',
            status: 'active',
            created: 300,
            customer: 'cus_1',
            metadata: { organization_id: 'org_other' },
          },
          {
            id: 'sub_other_customer',
            status: 'active',
            created: 400,
            customer: 'cus_other',
            metadata: { organization_id: 'org_1' },
          },
          {
            id: 'sub_unpaid',
            status: 'unpaid',
            created: 500,
            customer: 'cus_1',
            metadata: { organization_id: 'org_1' },
          },
          {
            id: 'sub_good',
            status: 'active',
            created: 200,
            customer: 'cus_1',
            metadata: { organization_id: 'org_1' },
          },
        ],
        has_more: false,
      });
      expect((await POST(req({}))).status).toBe(200);
      expect(apply).toHaveBeenCalledWith(expect.anything(), {
        customerId: 'cus_1',
        subscriptionId: 'sub_good',
      });
    });
    it('applies the newest live subscription on the org own customer', async () => {
      subscriptionsList.mockResolvedValueOnce({
        data: [
          {
            id: 'sub_old',
            status: 'active',
            created: 100,
            customer: 'cus_1',
            metadata: { organization_id: 'org_1' },
          },
          {
            id: 'sub_new',
            status: 'active',
            created: 200,
            customer: 'cus_1',
            metadata: { organization_id: 'org_1' },
          },
          {
            id: 'sub_dead',
            status: 'canceled',
            created: 300,
            customer: 'cus_1',
            metadata: { organization_id: 'org_1' },
          },
        ],
      });
      const res = await POST(req({}));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, data: { applied: true, recovered: true } });
      expect(sessionRetrieve).not.toHaveBeenCalled();
      expect(subscriptionsList).toHaveBeenCalledWith({
        customer: 'cus_1',
        status: 'all',
        limit: 100,
      });
      expect(apply).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ customerId: 'cus_1', subscriptionId: 'sub_new' }),
      );
    });

    it('202s (keep polling) when nothing is live yet, without applying anything', async () => {
      subscriptionsList.mockResolvedValueOnce({
        data: [
          {
            id: 'sub_i',
            status: 'incomplete',
            created: 100,
            customer: 'cus_1',
            metadata: { organization_id: 'org_1' },
          },
        ],
      });
      const res = await POST(req({}));
      expect(res.status).toBe(202);
      expect(await res.json()).toEqual({ ok: true, data: { applied: false, pending: true } });
      expect(apply).not.toHaveBeenCalled();
    });

    it('409s when the org has no Stripe customer at all', async () => {
      orgMaybeSingle.mockResolvedValueOnce({ data: { stripe_customer_id: null }, error: null });
      const res = await POST(req({}));
      expect(res.status).toBe(409);
      expect(subscriptionsList).not.toHaveBeenCalled();
      expect(apply).not.toHaveBeenCalled();
    });

    it('never reaches Stripe for a staff caller', async () => {
      getSession.mockResolvedValueOnce({ ...ADMIN, role: 'staff' });
      expect((await POST(req({}))).status).toBe(403);
      expect(subscriptionsList).not.toHaveBeenCalled();
    });
  });

  it('applies a complete subscription session through the shared apply (same code as the webhook)', async () => {
    const res = await POST(req({ session_id: 'cs_1' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, data: { applied: true } });
    expect(sessionRetrieve).toHaveBeenCalledWith('cs_1');
    expect(apply).toHaveBeenCalledWith(expect.anything(), {
      customerId: 'cus_1',
      subscriptionId: 'sub_new',
    });
  });

  it('keeps explicit-session confirmation pending without a verified payment source', async () => {
    apply.mockResolvedValueOnce({ kind: 'payment_method_missing', organizationId: 'org_1' });
    const response = await POST(req({ session_id: 'cs_1' }));
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ data: { applied: false, pending: true } });
  });

  it('refuses a session whose customer is not this org’s (tenant guard) before touching anything', async () => {
    orgMaybeSingle.mockResolvedValue({ data: { stripe_customer_id: 'cus_other' }, error: null });
    const res = await POST(req({ session_id: 'cs_1' }));
    expect(res.status).toBe(403);
    expect(apply).not.toHaveBeenCalled();
  });

  it('refuses a session stamped with another org’s id even if the customer matched', async () => {
    sessionRetrieve.mockResolvedValue({
      ...completeSession,
      metadata: { organization_id: 'org_2' },
    });
    expect((await POST(req({ session_id: 'cs_1' }))).status).toBe(403);
    expect(apply).not.toHaveBeenCalled();
  });

  it('accepts a legacy session with no metadata when the customer matches', async () => {
    sessionRetrieve.mockResolvedValue({ ...completeSession, metadata: {} });
    expect((await POST(req({ session_id: 'cs_1' }))).status).toBe(200);
    expect(apply).toHaveBeenCalled();
  });

  it('202s (not 200) while the session is still open — never claims an unfinished checkout applied', async () => {
    sessionRetrieve.mockResolvedValue({ ...completeSession, status: 'open' });
    const res = await POST(req({ session_id: 'cs_1' }));
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true, data: { applied: false, pending: true } });
    expect(apply).not.toHaveBeenCalled();
  });

  it('422s on a non-subscription (AI credit) session — that has its own confirm route', async () => {
    sessionRetrieve.mockResolvedValue({ ...completeSession, mode: 'payment' });
    expect((await POST(req({ session_id: 'cs_1' }))).status).toBe(422);
    expect(apply).not.toHaveBeenCalled();
  });

  it('503s when the org read fails (never guesses the tenant)', async () => {
    orgMaybeSingle.mockResolvedValue({ data: null, error: { message: 'db down' } });
    expect((await POST(req({ session_id: 'cs_1' }))).status).toBe(503);
    expect(sessionRetrieve).not.toHaveBeenCalled();
  });

  it('surfaces an apply failure as a 5xx so the client keeps polling instead of assuming success', async () => {
    apply.mockRejectedValue(new Error('stripe down'));
    const res = await POST(req({ session_id: 'cs_1' }));
    expect(res.status).toBeGreaterThanOrEqual(500);
  });

  it('409s a replayed session whose subscription was since superseded — nothing applied', async () => {
    // Browser history / reopened tab re-POSTs an old cs_ id. The apply's liveness
    // guard refuses; the route must not report it as applied.
    apply.mockResolvedValue({
      kind: 'stale_subscription',
      organizationId: 'org_1',
      subscriptionStatus: 'canceled',
    });
    const res = await POST(req({ session_id: 'cs_old' }));
    expect(res.status).toBe(409);
    const body = (await res.json()) as { ok: boolean; error: { message: string } };
    expect(body.ok).toBe(false);
    expect(body.error.message).toMatch(/no longer current/);
  });

  it('410s an expired session — terminal, so the client does not poll for it', async () => {
    sessionRetrieve.mockResolvedValue({ ...completeSession, status: 'expired' });
    const res = await POST(req({ session_id: 'cs_1' }));
    expect(res.status).toBe(410);
    expect(apply).not.toHaveBeenCalled();
  });

  it('404s an unknown session id (Stripe invalid_request) instead of a Sentry-paging 500', async () => {
    sessionRetrieve.mockRejectedValue(
      new Stripe.errors.StripeInvalidRequestError({
        type: 'invalid_request_error',
        message: 'No such checkout.session: cs_nope',
      }),
    );
    const res = await POST(req({ session_id: 'cs_nope' }));
    expect(res.status).toBe(404);
    expect(apply).not.toHaveBeenCalled();
  });
});
