import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';
import type { NextRequest } from 'next/server';

const createClientMock = vi.hoisted(() => vi.fn());
const bearerTokenMock = vi.hoisted(() => vi.fn());
const confirmWebOnboardingMock = vi.hoisted(() => vi.fn());
const checkRateLimitMock = vi.hoisted(() => vi.fn());
const loadMobileOnboardingStatusMock = vi.hoisted(() => vi.fn());
const standardLimiter = vi.hoisted(() => ({}));

vi.mock('@/lib/supabase/server', () => ({
  createClient: createClientMock,
  bearerToken: bearerTokenMock,
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: checkRateLimitMock,
  rateLimiters: { standard: standardLimiter },
}));
vi.mock('@/app/api/onboarding/confirm/route', () => ({
  POST: confirmWebOnboardingMock,
}));
vi.mock('@/lib/mobile/onboarding-status-load', () => ({
  loadMobileOnboardingStatus: loadMobileOnboardingStatusMock,
}));

import { GET, POST } from '../route';

const getUserMock = vi.fn();
const client = { auth: { getUser: getUserMock } };

function request(
  method: 'GET' | 'POST' = 'GET',
  version = String(MOBILE_API_VERSION),
): NextRequest {
  return new Request('http://test/api/mobile/onboarding', {
    method,
    headers: { 'X-ProcureMate-Mobile-Version': version },
    body:
      method === 'POST'
        ? JSON.stringify({
            facilityTypeId: 'assisted_living',
            facilityName: 'Maple Grove',
            locationNames: ['Pantry'],
          })
        : undefined,
  }) as unknown as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  bearerTokenMock.mockResolvedValue('valid-token');
  createClientMock.mockResolvedValue(client);
  getUserMock.mockResolvedValue({
    data: { user: { id: 'user-1', email: 'alex@example.com' } },
  });
  checkRateLimitMock.mockResolvedValue(null);
  loadMobileOnboardingStatusMock.mockResolvedValue({
    state: 'needs_onboarding',
    user: { id: 'user-1', email: 'alex@example.com' },
  });
  confirmWebOnboardingMock.mockResolvedValue(
    Response.json({ ok: true, data: { organizationId: 'org-1' } }),
  );
});

describe('/api/mobile/onboarding', () => {
  // The throttle sits BEFORE the status read: the already-onboarded retry path
  // returns from that read, so without this ordering an authenticated caller
  // could hammer the DB reads unthrottled.
  it('rate-limits POST before reading onboarding status', async () => {
    checkRateLimitMock.mockResolvedValueOnce(new Response(null, { status: 429 }));

    const response = await POST(request('POST'));

    expect(response.status).toBe(429);
    expect(checkRateLimitMock).toHaveBeenCalledWith(standardLimiter, 'user-1');
    expect(loadMobileOnboardingStatusMock).not.toHaveBeenCalled();
    expect(confirmWebOnboardingMock).not.toHaveBeenCalled();
  });

  it('requires a bearer-authenticated user before returning facility mappings', async () => {
    bearerTokenMock.mockResolvedValue(null);

    const response = await GET(request());

    expect(response.status).toBe(401);
    expect(createClientMock).not.toHaveBeenCalled();
  });

  it('returns the authoritative accepted facility mappings and suggestions', async () => {
    const response = await GET(request());
    const body = (await response.json()) as {
      ok: boolean;
      data: {
        facilityTypes: {
          id: string;
          vertical: string;
          locationSuggestions: string[];
        }[];
      };
    };

    expect(response.status).toBe(200);
    expect(body.ok).toBe(true);
    const nursingHome = body.data.facilityTypes.find((option) => option.id === 'nursing_home_ltc');
    expect(nursingHome).toMatchObject({
      id: 'nursing_home_ltc',
      vertical: 'nursing_home',
    });
    expect(nursingHome?.locationSuggestions).toContain('Central supply');
    expect(nursingHome?.locationSuggestions).not.toContain('Medication room');
    // Installed phones parse each option `.strict()`: exactly these six keys,
    // never the web rooms step's own wording fields.
    for (const option of body.data.facilityTypes) {
      expect(Object.keys(option).sort()).toEqual([
        'activityPrompt',
        'activityUnit',
        'id',
        'label',
        'locationSuggestions',
        'vertical',
      ]);
    }
    expect(body.data.facilityTypes.find((option) => option.id === 'other')).toMatchObject({
      id: 'other',
      vertical: 'other',
    });
    expect(checkRateLimitMock).toHaveBeenCalledWith(standardLimiter, 'user-1');
  });

  it('checks the mobile version before delegating confirmation to the existing transaction', async () => {
    const response = await POST(request('POST', '0'));

    expect(response.status).toBe(409);
    expect(confirmWebOnboardingMock).not.toHaveBeenCalled();
  });

  it('delegates confirmation unchanged to the existing bearer-aware onboarding route', async () => {
    const req = request('POST');
    const response = await POST(req);

    expect(response.status).toBe(200);
    expect(confirmWebOnboardingMock).toHaveBeenCalledWith(req);
    expect(getUserMock).toHaveBeenCalledWith('valid-token');
    expect(loadMobileOnboardingStatusMock).toHaveBeenCalledWith(client, {
      userId: 'user-1',
      email: 'alex@example.com',
    });
  });

  it('keeps each created room to { id, name } for the phone, dropping web-only fields', async () => {
    confirmWebOnboardingMock.mockResolvedValue(
      Response.json({
        ok: true,
        data: {
          organizationId: 'org-1',
          failedBuildings: [],
          createdRooms: [{ id: 'room-1', name: 'Pantry', buildingName: 'Maple Grove' }],
        },
      }),
    );

    const response = await POST(request('POST'));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: {
        organizationId: 'org-1',
        failedBuildings: [],
        createdRooms: [{ id: 'room-1', name: 'Pantry' }],
      },
    });
  });

  it('passes a refused confirmation through untouched', async () => {
    const refusal = Response.json(
      { ok: false, error: { message: 'Name taken', code: 'validation_error' } },
      { status: 422 },
    );
    confirmWebOnboardingMock.mockResolvedValue(refusal);

    const response = await POST(request('POST'));

    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: { message: 'Name taken', code: 'validation_error' },
    });
  });

  it('returns the existing workspace on an idempotent retry without mutating it again', async () => {
    loadMobileOnboardingStatusMock.mockResolvedValue({
      state: 'ready',
      organizationId: 'org-existing',
    });

    const response = await POST(request('POST'));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: { organizationId: 'org-existing', failedBuildings: [], createdRooms: [] },
    });
    expect(confirmWebOnboardingMock).not.toHaveBeenCalled();
  });
});
