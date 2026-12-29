import { AUTO_RENEWAL_DISCLOSURE_VERSION } from '@/lib/billing/disclosure';
import { describe, it, expect, vi, beforeEach } from 'vitest';

// Real pure logic (buildTrialSubscriptionCheckoutParams, canAdminister) runs; only IO mocked.
const getSession = vi.fn();
vi.mock('@/lib/auth/session', () => ({ getSession: () => getSession() }));

vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  rateLimiters: { standard: {} },
}));

// Configurable org lookup for the trial-alignment / read-error paths.
const orgMaybeSingle = vi.fn();
vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: () => ({
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: () => orgMaybeSingle() }) }) }),
  }),
}));

const ensureStripeCustomer = vi.fn();
vi.mock('@/lib/stripe/customer', () => ({
  ensureStripeCustomer: (...a: unknown[]) => ensureStripeCustomer(...a),
}));

const sessionsCreate = vi.fn();
const sessionsList = vi.fn();
const sessionsExpire = vi.fn();
const subscriptionsList = vi.fn();
vi.mock('@/lib/stripe/client', () => ({
  getStripe: () => ({
    subscriptions: { list: (...a: unknown[]) => subscriptionsList(...a) },
    checkout: {
      sessions: {
        create: (...a: unknown[]) => sessionsCreate(...a),
        list: (...a: unknown[]) => sessionsList(...a),
        expire: (...a: unknown[]) => sessionsExpire(...a),
      },
    },
  }),
  STRIPE_PRICES: {
    starter: () => 'price_base',
    pro: () => 'price_pro',
    camera: () => 'price_camera',
  },
}));

vi.mock('@/lib/url/origin', () => ({
  getRequestOrigin: () => 'https://www.procuremateai.com',
  getCanonicalOrigin: () => 'https://www.procuremateai.com',
}));

vi.mock('@/lib/stripe/plan-subscription', () => ({
  validatePlanPrices: () =>
    Promise.resolve({ starter: 'price_base', pro: 'price_pro', camera: 'price_camera' }),
}));
import { POST } from '../checkout/route';

const ADMIN = {
  userId: 'u-1',
  organizationId: 'o-1',
  role: 'owner',
  email: 'a@b.co',
  organizationName: 'Acme',
};

// Every real call must carry the auto-renewal consent (PM-394). Tests that are
// not ABOUT consent get it by default so they keep exercising what they mean to;
// `rawReq` is the escape hatch for the consent cases themselves.
function req(body: Record<string, unknown> = {}) {
  // headers present so assertSameOrigin (no Origin/Referer → same-origin) can read them.
  return rawReq({
    acceptedDisclosure: true,
    disclosureVersion: AUTO_RENEWAL_DISCLOSURE_VERSION,
    plan: 'starter',
    extraCameras: 0,
    ...body,
  });
}
function rawReq(body: unknown) {
  return { json: () => Promise.resolve(body), headers: new Headers() } as never;
}
function badBodyReq() {
  return {
    json: () => Promise.reject(new Error('no body')),
    headers: new Headers(),
  } as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  sessionsList.mockResolvedValue({ data: [], has_more: false });
  sessionsExpire.mockResolvedValue({ status: 'expired' });
  subscriptionsList.mockResolvedValue({ data: [], has_more: false });
  ensureStripeCustomer.mockResolvedValue('cus_1');
  sessionsCreate.mockResolvedValue({
    client_secret: 'cs_test_1',
    url: 'https://checkout.stripe.com/c/pay/xyz',
  });
  // Default: a mid-trial org with 10 days left.
  orgMaybeSingle.mockResolvedValue({
    data: { trial_ends_at: new Date(Date.now() + 10 * 86_400_000).toISOString() },
  });
});

describe('POST /api/stripe/checkout', () => {
  it('401s with no session', async () => {
    getSession.mockResolvedValue(null);
    expect((await POST(req())).status).toBe(401);
  });

  it('403s for staff (not an admin)', async () => {
    getSession.mockResolvedValue({ ...ADMIN, role: 'staff' });
    expect((await POST(req())).status).toBe(403);
  });

  it('creates a subscription-mode session with the promo box and the REMAINING trial days (never a fresh 30)', async () => {
    getSession.mockResolvedValue(ADMIN);
    const res = await POST(req({}));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, data: { clientSecret: 'cs_test_1' } });
    const params = sessionsCreate.mock.calls[0]?.[0];
    expect(params).toMatchObject({
      mode: 'subscription',
      ui_mode: 'embedded_page',
      allow_promotion_codes: true,
      payment_method_collection: 'always',
      line_items: [{ price: 'price_base', quantity: 1 }],
    });
    // 10 days remain → ~10 trial days (ceil rounds up by at most a day), NOT 30.
    expect(params.subscription_data.trial_period_days).toBeGreaterThanOrEqual(10);
    expect(params.subscription_data.trial_period_days).toBeLessThanOrEqual(11);
  });

  it('omits the trial (charges now) only when the trial is already over', async () => {
    getSession.mockResolvedValue(ADMIN);
    orgMaybeSingle.mockResolvedValue({
      data: { trial_ends_at: new Date(Date.now() - 86_400_000).toISOString() },
    });
    await POST(req({}));
    expect(sessionsCreate.mock.calls[0]?.[0].subscription_data.trial_period_days).toBeUndefined();
  });

  it('503s (does NOT charge) when the trial_ends_at read fails — never silently charges', async () => {
    getSession.mockResolvedValue(ADMIN);
    orgMaybeSingle.mockResolvedValue({ data: null, error: { message: 'db down' } });
    const res = await POST(req({}));
    expect(res.status).toBe(503);
    expect(sessionsCreate).not.toHaveBeenCalled();
  });

  // PM-394. A card may not be captured without an active agreement to the
  // auto-renewal terms, so the permissive bare-POST default this route used to
  // have is now a rejection — including for a stale bundle that doesn't know to
  // send it. Server-side, because a checkbox the client can skip is not a control.
  it('422s a bare POST — no consent, no checkout session', async () => {
    getSession.mockResolvedValue(ADMIN);
    const res = await POST(badBodyReq());
    expect(res.status).toBe(422);
    expect(sessionsCreate).not.toHaveBeenCalled();
  });

  it('422s when the disclosure is explicitly declined', async () => {
    getSession.mockResolvedValue(ADMIN);
    const res = await POST(rawReq({ mode: 'embedded', acceptedDisclosure: false }));
    expect(res.status).toBe(422);
    expect(sessionsCreate).not.toHaveBeenCalled();
  });

  it('tells the user how to recover rather than just "invalid request"', async () => {
    getSession.mockResolvedValue(ADMIN);
    const body = (await (await POST(rawReq({}))).json()) as { error: { message: string } };
    expect(body.error.message).toContain('refresh');
    expect(body.error.message).toContain('auto-renewal');
  });

  it('stamps the consent onto the Stripe session with a server clock and a copy version', async () => {
    getSession.mockResolvedValue(ADMIN);
    const before = Date.now();
    await POST(req({}));
    const params = sessionsCreate.mock.calls[0]?.[0];
    for (const meta of [params.metadata, params.subscription_data.metadata]) {
      expect(meta.auto_renewal_consent_version).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      const at = Date.parse(meta.auto_renewal_consent_at);
      expect(at).toBeGreaterThanOrEqual(before);
      expect(at).toBeLessThanOrEqual(Date.now());
    }
  });

  it('returns a redirect URL (not a client secret) for hosted mode', async () => {
    getSession.mockResolvedValue(ADMIN);
    const res = await POST(req({ mode: 'hosted' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      data: { url: 'https://checkout.stripe.com/c/pay/xyz' },
    });
    const params = sessionsCreate.mock.calls[0]?.[0];
    expect(params).toMatchObject({ mode: 'subscription', success_url: expect.any(String) });
    expect(params.ui_mode).toBeUndefined();
  });

  it('422s on an unknown mode', async () => {
    getSession.mockResolvedValue(ADMIN);
    const res = await POST(req({ mode: 'popup' }));
    expect(res.status).toBe(422);
    expect(sessionsCreate).not.toHaveBeenCalled();
  });

  it('502s if Stripe returns no client secret in embedded mode', async () => {
    getSession.mockResolvedValue(ADMIN);
    sessionsCreate.mockResolvedValue({ url: 'https://checkout.stripe.com/c/pay/xyz' });
    expect((await POST(req({ mode: 'embedded' }))).status).toBe(502);
  });

  it('502s if Stripe returns no URL in hosted mode', async () => {
    getSession.mockResolvedValue(ADMIN);
    sessionsCreate.mockResolvedValue({ client_secret: 'cs_test_1' });
    expect((await POST(req({ mode: 'hosted' }))).status).toBe(502);
  });
});

describe('checkout duplicate-charge protection', () => {
  const open = {
    id: 'cs_previous',
    mode: 'subscription',
    status: 'open',
    ui_mode: 'embedded_page',
    client_secret: 'same_secret',
    metadata: {
      organization_id: 'o-1',
      billing_plan: 'starter',
      paid_camera_count: '0',
      auto_renewal_consent_version: AUTO_RENEWAL_DISCLOSURE_VERSION,
      checkout_base_price_id: 'price_base',
      checkout_camera_price_id: 'price_camera',
    },
  };
  beforeEach(() => getSession.mockResolvedValue(ADMIN));
  it('reuses the existing exact checkout instead of sending changed consent with its idempotency key', async () => {
    sessionsList.mockResolvedValue({ data: [open], has_more: false });
    expect(await (await POST(req())).json()).toEqual({
      ok: true,
      data: { clientSecret: 'same_secret' },
    });
    expect(sessionsCreate).not.toHaveBeenCalled();
    expect(sessionsExpire).not.toHaveBeenCalled();
  });
  it('expires the previous plan before creating a different selection', async () => {
    sessionsList.mockResolvedValue({ data: [open], has_more: false });
    expect((await POST(req({ plan: 'pro', extraCameras: 2 }))).status).toBe(200);
    expect(sessionsExpire).toHaveBeenCalledWith('cs_previous');
    expect(sessionsExpire.mock.invocationCallOrder[0]).toBeLessThan(
      sessionsCreate.mock.invocationCallOrder[0]!,
    );
    expect(sessionsCreate.mock.calls[0]?.[1]).toEqual({
      idempotencyKey: 'plan-checkout-o-1-cs_previous',
    });
    expect(sessionsCreate.mock.calls[0]?.[0].line_items).toEqual([
      { price: 'price_pro', quantity: 1 },
      { price: 'price_camera', quantity: 2 },
    ]);
  });
  it('expires embedded checkout before issuing the hosted fallback', async () => {
    sessionsList.mockResolvedValue({ data: [open], has_more: false });
    expect((await POST(req({ mode: 'hosted' }))).status).toBe(200);
    expect(sessionsExpire).toHaveBeenCalledWith('cs_previous');
  });
  it('never creates another checkout if the old one completes during expiration', async () => {
    sessionsList.mockResolvedValue({ data: [open], has_more: false });
    sessionsExpire.mockRejectedValue(new Error('already completed'));
    expect((await POST(req({ plan: 'pro' }))).status).toBe(500);
    expect(sessionsCreate).not.toHaveBeenCalled();
  });
  it.each(['active', 'past_due', 'unpaid', 'incomplete'])(
    'blocks a new checkout for an existing %s subscription',
    async (status) => {
      subscriptionsList.mockResolvedValue({ data: [{ status }], has_more: false });
      expect((await POST(req())).status).toBe(409);
      expect(sessionsCreate).not.toHaveBeenCalled();
    },
  );
  it('fails closed when the session list is incomplete', async () => {
    sessionsList.mockResolvedValue({ data: [open], has_more: true });
    expect((await POST(req())).status).toBe(409);
    expect(sessionsCreate).not.toHaveBeenCalled();
  });
  it('does not charge when the org is missing', async () => {
    orgMaybeSingle.mockResolvedValue({ data: null, error: null });
    expect((await POST(req())).status).toBe(503);
    expect(sessionsCreate).not.toHaveBeenCalled();
  });
});

it('reuses the hosted_page session returned by the pinned Stripe API', async () => {
  getSession.mockResolvedValue(ADMIN);
  sessionsList.mockResolvedValue({
    data: [
      {
        id: 'cs_hosted',
        mode: 'subscription',
        status: 'open',
        ui_mode: 'hosted_page',
        url: 'https://checkout.stripe.com/existing',
        metadata: {
          organization_id: 'o-1',
          billing_plan: 'starter',
          paid_camera_count: '0',
          auto_renewal_consent_version: AUTO_RENEWAL_DISCLOSURE_VERSION,
          checkout_base_price_id: 'price_base',
          checkout_camera_price_id: 'price_camera',
        },
      },
    ],
    has_more: false,
  });
  expect(await (await POST(req({ mode: 'hosted' }))).json()).toEqual({
    ok: true,
    data: { url: 'https://checkout.stripe.com/existing' },
  });
  expect(sessionsCreate).not.toHaveBeenCalled();
});
