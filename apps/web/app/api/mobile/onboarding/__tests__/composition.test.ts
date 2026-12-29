import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';
import type { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  after: vi.fn(),
  bearerToken: vi.fn(),
  checkRateLimit: vi.fn(),
  createClient: vi.fn(),
  createServiceRoleClient: vi.fn(),
  deriveVendorUniverseConfig: vi.fn(),
  runVendorDiscoveryAndSeed: vi.fn(),
}));

vi.mock('next/server', () => ({
  after: mocks.after,
  NextResponse: {
    json: (body: unknown, init?: ResponseInit) => Response.json(body, init),
  },
}));

vi.mock('@/lib/supabase/server', () => ({
  bearerToken: mocks.bearerToken,
  createClient: mocks.createClient,
}));

vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: mocks.createServiceRoleClient,
}));

vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: {} },
}));

vi.mock('@/lib/vendor-universe/seed', () => ({
  deriveVendorUniverseConfig: mocks.deriveVendorUniverseConfig,
  runVendorDiscoveryAndSeed: mocks.runVendorDiscoveryAndSeed,
}));

import { POST } from '../route';

const getUser = vi.fn();
const rpc = vi.fn();
const maybeSingle = vi.fn();
const userQuery = {
  select: vi.fn(),
  eq: vi.fn(),
  is: vi.fn(),
  maybeSingle,
};
// commitOrgStructure (Bug fix: it now reads the first building's rooms back
// in the same request instead of the client re-fetching /api/locations)
// looks up the org's first building via `locations`, then its rooms.
const locationsMaybeSingle = vi.fn();
const locationsQuery = {
  select: vi.fn(),
  eq: vi.fn(),
  order: vi.fn(),
  limit: vi.fn(),
  maybeSingle: locationsMaybeSingle,
};
const roomsOrder = vi.fn();
const roomsQuery = {
  select: vi.fn(),
  eq: vi.fn(),
  order: roomsOrder,
};
const from = vi.fn();
const rlsClient = { auth: { getUser }, from, rpc };
const upsert = vi.fn();
const serviceFrom = vi.fn();
const serviceClient = { from: serviceFrom };

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('STRIPE_SECRET_KEY', '');

  userQuery.select.mockReturnValue(userQuery);
  userQuery.eq.mockReturnValue(userQuery);
  userQuery.is.mockReturnValue(userQuery);
  maybeSingle.mockResolvedValue({ data: { organization_id: null }, error: null });

  locationsQuery.select.mockReturnValue(locationsQuery);
  locationsQuery.eq.mockReturnValue(locationsQuery);
  locationsQuery.order.mockReturnValue(locationsQuery);
  locationsQuery.limit.mockReturnValue(locationsQuery);
  locationsMaybeSingle.mockResolvedValue({ data: { id: 'bld-main' }, error: null });

  roomsQuery.select.mockReturnValue(roomsQuery);
  roomsQuery.eq.mockReturnValue(roomsQuery);
  roomsOrder.mockResolvedValue({ data: [{ id: 'room-1', name: 'Pantry' }], error: null });

  from.mockImplementation((table: string) => {
    if (table === 'users') return userQuery;
    if (table === 'locations') return locationsQuery;
    if (table === 'rooms') return roomsQuery;
    throw new Error(`Unexpected RLS table: ${table}`);
  });

  getUser.mockResolvedValue({
    data: { user: { id: 'user-1', email: 'alex@example.com' } },
  });
  rpc.mockResolvedValue({ data: 'org-1', error: null });
  mocks.bearerToken.mockResolvedValue('valid-token');
  mocks.createClient.mockResolvedValue(rlsClient);
  mocks.checkRateLimit.mockResolvedValue(null);

  upsert.mockResolvedValue({ error: null });
  serviceFrom.mockReturnValue({ upsert });
  mocks.createServiceRoleClient.mockReturnValue(serviceClient);
  mocks.deriveVendorUniverseConfig.mockReturnValue({
    organization_id: 'org-1',
    locations: [],
    what_they_buy: [],
    org_type: 'nursing_home',
    tax_status: null,
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('mobile onboarding bearer composition', () => {
  it('runs the real delegated POST with the bearer-bound RLS client and returns its envelope', async () => {
    const request = new Request('http://test/api/mobile/onboarding', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer valid-token',
        'Content-Type': 'application/json',
        'X-ProcureMate-Mobile-Version': String(MOBILE_API_VERSION),
      },
      body: JSON.stringify({
        facilityTypeId: 'assisted_living',
        facilityName: 'Maple Grove',
        locationNames: ['Pantry'],
      }),
    }) as unknown as NextRequest;

    const response = await POST(request);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: {
        organizationId: 'org-1',
        failedBuildings: [],
        createdRooms: [{ id: 'room-1', name: 'Pantry' }],
      },
    });
    expect(getUser.mock.calls).toEqual([['valid-token'], [undefined]]);
    expect(from).toHaveBeenCalledWith('users');
    expect(rpc).toHaveBeenCalledWith(
      'create_org_with_locations',
      expect.objectContaining({
        p_name: 'Maple Grove',
        p_location_names: ['Pantry'],
        p_vertical: 'nursing_home',
      }),
    );
    expect(mocks.createClient).toHaveBeenCalledTimes(2);
  });
});
