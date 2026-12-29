import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AUTO_RENEWAL_DISCLOSURE_VERSION } from '@/lib/billing/disclosure';
import type * as PlanSubscription from '@/lib/stripe/plan-subscription';

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  cameraAccess: vi.fn(),
  org: vi.fn(),
  list: vi.fn(),
  update: vi.fn(),
  customerRetrieve: vi.fn(),
  validate: vi.fn(),
  sync: vi.fn(),
}));
vi.mock('@/lib/auth/session', () => ({ getSession: mocks.session }));
vi.mock('@/lib/billing/camera-access', () => ({ loadCameraPlanAccess: mocks.cameraAccess }));
vi.mock('@/lib/rate-limit', () => ({
  rateLimiters: { standard: {} },
  checkRateLimit: vi.fn().mockResolvedValue(null),
}));
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn().mockResolvedValue({
    from: () => ({ select: () => ({ eq: () => ({ single: mocks.org }) }) }),
  }),
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: () => ({ trusted: true }) }));
vi.mock('@/lib/stripe/client', () => ({
  getStripe: () => ({
    subscriptions: { list: mocks.list, update: mocks.update },
    customers: { retrieve: mocks.customerRetrieve },
  }),
}));
vi.mock('@/lib/stripe/plan-subscription', async (importOriginal) => ({
  ...(await importOriginal<typeof PlanSubscription>()),
  validatePlanPrices: mocks.validate,
}));
vi.mock('@/lib/stripe/subscription-sync', () => ({ syncSubscriptionPlan: mocks.sync }));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn() } }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn() }));

import { POST } from '../route';

const PRICES = { starter: 'price_starter', pro: 'price_pro', camera: 'price_camera' };
const selection = {
  plan: 'pro',
  extraCameras: 1,
  acceptedDisclosure: true,
  disclosureVersion: AUTO_RENEWAL_DISCLOSURE_VERSION,
};
const subscription = {
  id: 'sub_current',
  customer: 'cus_org',
  status: 'active',
  default_payment_method: 'pm_1',
  cancel_at_period_end: false,
  schedule: null,
  metadata: { organization_id: 'org-1' },
  items: { has_more: false, data: [{ id: 'si_base', price: { id: PRICES.starter }, quantity: 1 }] },
};
function request(body: unknown = selection, origin = 'https://example.test'): NextRequest {
  return new Request('https://example.test/api/billing/plan', {
    method: 'POST',
    headers: { host: 'example.test', origin, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }) as NextRequest;
}
beforeEach(() => {
  vi.clearAllMocks();
  mocks.session.mockResolvedValue({ userId: 'user-1', organizationId: 'org-1', role: 'owner' });
  mocks.cameraAccess.mockResolvedValue({ allocated: 0, capacity: 0, allowed: false });
  mocks.org.mockResolvedValue({ data: { stripe_customer_id: 'cus_org' }, error: null });
  mocks.validate.mockResolvedValue(PRICES);
  mocks.list.mockResolvedValue({ has_more: false, data: [subscription] });
  mocks.update.mockResolvedValue({
    ...subscription,
    id: 'sub_current',
    metadata: { billing_plan: 'pro' },
  });
  mocks.sync.mockResolvedValue(undefined);
  mocks.customerRetrieve.mockResolvedValue({
    id: 'cus_org',
    invoice_settings: { default_payment_method: null },
  });
});

describe('POST /api/billing/plan', () => {
  it('requires a real payment source before changing a cardless trial or writing consent', async () => {
    mocks.list.mockResolvedValueOnce({
      has_more: false,
      data: [
        {
          ...subscription,
          status: 'trialing',
          default_payment_method: null,
          default_source: null,
          metadata: {
            organization_id: 'org-1',
            auto_renewal_consent_version: AUTO_RENEWAL_DISCLOSURE_VERSION,
          },
        },
      ],
    });
    const response = await POST(request({ ...selection, extraCameras: 999 }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: 'checkout_required' } });
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.sync).not.toHaveBeenCalled();
  });

  it('allows plan changes with a customer-level default payment method', async () => {
    mocks.list.mockResolvedValueOnce({
      has_more: false,
      data: [{ ...subscription, default_payment_method: null }],
    });
    mocks.customerRetrieve.mockResolvedValueOnce({
      id: 'cus_org',
      invoice_settings: { default_payment_method: 'pm_customer' },
    });
    expect((await POST(request())).status).toBe(200);
    expect(mocks.update).toHaveBeenCalledTimes(1);
  });

  it('requires authentication and an administrator before touching Stripe', async () => {
    mocks.session.mockResolvedValueOnce(null);
    expect((await POST(request())).status).toBe(401);
    mocks.session.mockResolvedValueOnce({
      userId: 'staff',
      organizationId: 'org-1',
      role: 'staff',
    });
    expect((await POST(request())).status).toBe(403);
    expect(mocks.list).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('rejects a cross-origin billing change', async () => {
    const response = await POST(request(selection, 'https://attacker.test'));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: 'csrf' } });
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it.each([
    { ...selection, acceptedDisclosure: false },
    { ...selection, disclosureVersion: 'expired-copy' },
    { ...selection, extraCameras: -1 },
    { ...selection, extraCameras: 1.5 },
    { ...selection, plan: 'starter', extraCameras: 1 },
  ])('rejects invalid consent or an unsupported camera selection %#', async (body) => {
    expect((await POST(request(body))).status).toBe(422);
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('does not alter Stripe when connected cameras exceed the requested capacity', async () => {
    mocks.cameraAccess.mockResolvedValueOnce({ allocated: 3, capacity: 3, allowed: true });
    const response = await POST(request());
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: 'camera_capacity' } });
    expect(mocks.list).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('lets a trial customer choose Starter conversion while keeping the trial camera until expiry', async () => {
    mocks.cameraAccess.mockResolvedValueOnce({
      allocated: 1,
      capacity: 1,
      allowed: true,
      trialEndsAt: '2099-01-01T00:00:00Z',
    });
    mocks.list.mockResolvedValueOnce({
      has_more: false,
      data: [{ ...subscription, status: 'trialing' }],
    });
    const response = await POST(request({ ...selection, plan: 'starter', extraCameras: 0 }));
    expect(response.status).toBe(200);
    expect(mocks.update).toHaveBeenCalledWith(
      'sub_current',
      expect.objectContaining({
        items: [{ id: 'si_base', price: PRICES.starter, quantity: 1 }],
        billing_cycle_anchor: 'unchanged',
      }),
    );
  });

  it('updates the same subscription, without proration, and synchronizes returned entitlements', async () => {
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      data: { plan: 'pro', extraCameras: 1, monthlyUsd: 600 },
    });
    expect(mocks.list).toHaveBeenCalledWith({ customer: 'cus_org', status: 'all', limit: 100 });
    expect(mocks.update).toHaveBeenCalledWith(
      'sub_current',
      expect.objectContaining({
        items: [
          { id: 'si_base', price: PRICES.pro, quantity: 1 },
          { price: PRICES.camera, quantity: 1 },
        ],
        proration_behavior: 'none',
        billing_cycle_anchor: 'unchanged',
      }),
    );
    expect(mocks.update.mock.calls[0]?.[1]).toMatchObject({
      metadata: {
        billing_plan: 'pro',
        paid_camera_count: '1',
        auto_renewal_consent_version: AUTO_RENEWAL_DISCLOSURE_VERSION,
      },
    });
    expect(mocks.sync).toHaveBeenCalledWith(
      { trusted: true },
      await mocks.update.mock.results[0]!.value,
      'org-1',
    );
  });

  it.each([
    { has_more: true, data: [subscription] },
    { has_more: false, data: [] },
    { has_more: false, data: [subscription, { ...subscription, id: 'sub_duplicate' }] },
    { has_more: false, data: [{ ...subscription, metadata: { organization_id: 'other-org' } }] },
    { has_more: false, data: [{ ...subscription, cancel_at_period_end: true }] },
    { has_more: false, data: [{ ...subscription, schedule: 'schedule-1' }] },
  ])('refuses ambiguous, foreign or scheduled subscriptions %#', async (list) => {
    mocks.list.mockResolvedValueOnce(list);
    expect((await POST(request())).status).toBe(409);
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('does not claim success when the entitlement mirror fails after Stripe updates', async () => {
    mocks.sync.mockRejectedValueOnce(new Error('DB unavailable'));
    expect((await POST(request())).status).toBe(500);
    expect(mocks.update).toHaveBeenCalledTimes(1);
  });

  it.each(['past_due', 'unpaid'])(
    'requires payment recovery before changing an overdue %s plan',
    async (status) => {
      mocks.list.mockResolvedValueOnce({ has_more: false, data: [{ ...subscription, status }] });
      expect((await POST(request())).status).toBe(409);
      expect(mocks.update).not.toHaveBeenCalled();
      expect(mocks.sync).not.toHaveBeenCalled();
    },
  );
});
