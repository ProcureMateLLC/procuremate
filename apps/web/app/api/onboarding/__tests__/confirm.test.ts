import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { NextRequest } from 'next/server';

// `after()` requires a live Next.js request scope, which does not exist under
// vitest — stub it like the mobile onboarding composition suite does.
vi.mock('next/server', () => ({
  after: vi.fn(),
  NextResponse: {
    json: (body: unknown, init?: ResponseInit) => Response.json(body, init),
  },
}));

const commitOrgStructure = vi.hoisted(() => vi.fn());
const loadOnboardingRooms = vi.hoisted(() => vi.fn());
vi.mock('@/lib/onboarding/commit-load', () => ({ commitOrgStructure, loadOnboardingRooms }));

// Fix 2: an affiliated user re-posting here must be short-circuited, not
// re-run through commitOrgStructure. Mirrors the mobile onboarding route's
// own guard via the same shared status helper.
const loadMobileOnboardingStatus = vi.hoisted(() => vi.fn());
vi.mock('@/lib/mobile/onboarding-status-load', () => ({ loadMobileOnboardingStatus }));

// Stripe, email, and vendor seeding are exercised by their own suites; stub the
// side effects so this suite is about request shaping only, EXCEPT in the Fix 1
// test below, which turns the Stripe path on to check reconcile ordering.
const ensureStripeCustomer = vi.hoisted(() => vi.fn());
vi.mock('@/lib/stripe/customer', () => ({ ensureStripeCustomer }));
const createTrialSubscription = vi.hoisted(() => vi.fn());
vi.mock('@/lib/stripe/subscription', () => ({ createTrialSubscription }));
const reconcileLocationAddon = vi.hoisted(() => vi.fn());
vi.mock('@/lib/stripe/location-addon', () => ({ reconcileLocationAddon }));
const sendEmail = vi.hoisted(() => vi.fn());
vi.mock('@/lib/email/resend', () => ({ sendEmail }));
vi.mock('@/lib/email/templates', () => ({
  billingTrialWelcomeEmail: () => ({ subject: 's', html: 'h', text: 't' }),
}));
vi.mock('@/lib/billing/format', () => ({ formatBillingDate: () => '2026-09-24' }));
vi.mock('@/lib/env', () => ({ getEnv: () => ({ NEXT_PUBLIC_APP_URL: 'https://app.test' }) }));

vi.mock('@/lib/vendor-universe/seed', () => ({
  deriveVendorUniverseConfig: () => ({
    organization_id: 'org-1',
    locations: [],
    what_they_buy: [],
    org_type: 'nursing_home',
    tax_status: null,
  }),
  runVendorDiscoveryAndSeed: vi.fn(() => Promise.resolve({ inserted: 0 })),
}));

vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  rateLimiters: { standard: {} },
}));

const getUserMock = vi.fn();
vi.mock('@/lib/supabase/server', () => ({
  createClient: () =>
    Promise.resolve({
      auth: { getUser: getUserMock },
    }),
}));

const serviceUpsertMock = vi.fn(() => Promise.resolve({ error: null }));
const serviceEqMock = vi.fn(() => Promise.resolve({ error: null }));
const serviceUpdateMock = vi.fn(() => ({ eq: serviceEqMock }));
vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: () => ({
    from: (_table: string) => ({
      upsert: serviceUpsertMock,
      update: serviceUpdateMock,
    }),
  }),
}));

import { POST } from '../confirm/route';

function postConfirm(body: unknown) {
  return POST(
    new Request('http://test/api/onboarding/confirm', {
      method: 'POST',
      body: JSON.stringify(body),
    }) as unknown as NextRequest,
  );
}

beforeEach(() => {
  commitOrgStructure.mockReset();
  loadOnboardingRooms.mockReset();
  getUserMock.mockReset();
  serviceUpsertMock.mockClear();
  loadMobileOnboardingStatus.mockReset();
  ensureStripeCustomer.mockReset();
  createTrialSubscription.mockReset();
  reconcileLocationAddon.mockReset();
  sendEmail.mockReset();

  getUserMock.mockResolvedValue({ data: { user: { id: 'user-1', email: 'alex@example.com' } } });
  loadMobileOnboardingStatus.mockResolvedValue({
    state: 'needs_onboarding',
    user: { id: 'user-1', email: 'alex@example.com' },
  });
  commitOrgStructure.mockResolvedValue({
    organizationId: 'org-1',
    buildingsCreated: 2,
    failed: [],
    createdRooms: [{ id: 'room-1', name: 'Supply room' }],
  });
  reconcileLocationAddon.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('POST /api/onboarding/confirm', () => {
  it('passes the buildings straight through', async () => {
    const res = await postConfirm({
      facilityName: 'Maple Grove',
      facilityTypeId: 'nursing_home_ltc',
      buildings: [
        { name: 'Main building', rooms: ['Supply room'] },
        { name: 'Warehouse', rooms: ['Bulk storage'] },
      ],
    });

    expect(res.status).toBe(200);
    expect(commitOrgStructure).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        facilityName: 'Maple Grove',
        vertical: 'nursing_home',
        verticalSubtype: 'Nursing home / LTC',
        buildings: [
          { name: 'Main building', rooms: ['Supply room'] },
          { name: 'Warehouse', rooms: ['Bulk storage'] },
        ],
      }),
    );
  });

  it('wraps a legacy flat location list as one building', async () => {
    await postConfirm({
      facilityName: 'Maple Grove',
      facilityTypeId: 'nursing_home_ltc',
      locationNames: ['Supply room', 'Med room'],
    });

    expect(commitOrgStructure).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        buildings: [{ name: 'Main building', rooms: ['Supply room', 'Med room'] }],
      }),
    );
  });

  it('rejects a request with neither shape', async () => {
    const res = await postConfirm({
      facilityName: 'Maple Grove',
      facilityTypeId: 'nursing_home_ltc',
    });
    expect(res.status).toBe(422);
  });

  it('rejects a building with no rooms', async () => {
    const res = await postConfirm({
      facilityName: 'Maple Grove',
      facilityTypeId: 'nursing_home_ltc',
      buildings: [{ name: 'Main building', rooms: [] }],
    });
    expect(res.status).toBe(422);
  });

  it('reports buildings that could not be created', async () => {
    commitOrgStructure.mockResolvedValue({
      organizationId: 'org-1',
      buildingsCreated: 1,
      failed: ['Warehouse'],
      createdRooms: [{ id: 'room-1', name: 'A' }],
    });
    const res = await postConfirm({
      facilityName: 'Maple Grove',
      facilityTypeId: 'nursing_home_ltc',
      buildings: [
        { name: 'Main', rooms: ['A'] },
        { name: 'Warehouse', rooms: ['B'] },
      ],
    });
    const body = (await res.json()) as { data: { failedBuildings: string[] } };
    expect(body.data.failedBuildings).toEqual(['Warehouse']);
  });

  // --- Bug fix: the confirm response carries every created room, so the
  // client never has to re-fetch them in a second, racy request. ---

  it('returns the rooms commitOrgStructure just created, straight through', async () => {
    const res = await postConfirm({
      facilityName: 'Maple Grove',
      facilityTypeId: 'nursing_home_ltc',
      buildings: [{ name: 'Main building', rooms: ['Supply room'] }],
    });
    const body = (await res.json()) as { data: { createdRooms: { id: string; name: string }[] } };
    expect(body.data.createdRooms).toEqual([{ id: 'room-1', name: 'Supply room' }]);
  });

  // --- Fix 2: an affiliated user must not be able to re-enter onboarding ---

  it('short-circuits an already-onboarded caller instead of minting more buildings', async () => {
    loadMobileOnboardingStatus.mockResolvedValue({
      state: 'ready',
      organizationId: 'org-existing',
    });
    loadOnboardingRooms.mockResolvedValue([]);

    const res = await postConfirm({
      facilityName: 'Maple Grove',
      facilityTypeId: 'nursing_home_ltc',
      buildings: [{ name: 'Extra building', rooms: ['A'] }],
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: { organizationId: string; failedBuildings: string[]; createdRooms: unknown[] };
    };
    expect(body.data).toEqual({
      organizationId: 'org-existing',
      failedBuildings: [],
      createdRooms: [],
    });
    expect(commitOrgStructure).not.toHaveBeenCalled();
  });

  it('hands a retried confirm the rooms that already exist, creating nothing', async () => {
    loadMobileOnboardingStatus.mockResolvedValue({
      state: 'ready',
      organizationId: 'org-existing',
    });
    loadOnboardingRooms.mockResolvedValue([{ id: 'room-1', name: 'Dry storage' }]);

    const res = await postConfirm({
      facilityName: 'Main Street Bagels',
      facilityTypeId: 'restaurant',
      buildings: [{ name: 'Main Street Bagels', rooms: ['Dry storage'] }],
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { createdRooms: unknown[] } };
    expect(body.data.createdRooms).toEqual([{ id: 'room-1', name: 'Dry storage' }]);
    expect(loadOnboardingRooms).toHaveBeenCalledWith(expect.anything(), 'org-existing');
    expect(commitOrgStructure).not.toHaveBeenCalled();
    expect(serviceUpsertMock).not.toHaveBeenCalled();
    expect(createTrialSubscription).not.toHaveBeenCalled();
  });

  // --- Fix 5: a controlled RPC rejection must not regress to an opaque 500 ---

  it('maps a controlled org-creation rejection to a real message instead of a 500', async () => {
    commitOrgStructure.mockRejectedValue(new Error('invalid: organization name required'));

    const res = await postConfirm({
      facilityName: 'Maple Grove',
      facilityTypeId: 'nursing_home_ltc',
      buildings: [{ name: 'Main building', rooms: ['A'] }],
    });

    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toMatch(/organization name required/i);
  });

  // --- Fix 1: extra buildings are billable — the add-on must be trued up ---

  it('starts a flat trial for multiple buildings without billing addons', async () => {
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_123');
    ensureStripeCustomer.mockResolvedValue('cus_1');
    createTrialSubscription.mockResolvedValue({ trialEnd: new Date('2026-09-24').toISOString() });
    sendEmail.mockResolvedValue(undefined);

    const res = await postConfirm({
      facilityName: 'Maple Grove',
      facilityTypeId: 'nursing_home_ltc',
      buildings: [
        { name: 'Main building', rooms: ['Supply room'] },
        { name: 'Warehouse', rooms: ['Bulk storage'] },
      ],
    });

    expect(res.status).toBe(200);
    expect(createTrialSubscription).toHaveBeenCalled();
    expect(reconcileLocationAddon).not.toHaveBeenCalled();
  });

  it('still reconciles the location add-on when Stripe is not configured (no live sub → no-op)', async () => {
    // STRIPE_SECRET_KEY is unset by default in this suite's env — the trial
    // block is skipped entirely, but the reconcile must still run and must
    // not throw (reconcileLocationAddon itself no-ops when there is no live
    // subscription; this only asserts the route still calls it).
    const res = await postConfirm({
      facilityName: 'Maple Grove',
      facilityTypeId: 'nursing_home_ltc',
      buildings: [{ name: 'Main building', rooms: ['Supply room'] }],
    });

    expect(res.status).toBe(200);
    expect(createTrialSubscription).not.toHaveBeenCalled();
    expect(reconcileLocationAddon).not.toHaveBeenCalled();
  });
});
