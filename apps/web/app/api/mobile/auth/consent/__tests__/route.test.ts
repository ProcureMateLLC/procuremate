import { beforeEach, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';
import {
  MOBILE_API_VERSION,
  MOBILE_API_VERSION_HEADER,
  LEGAL_CONSENT_VERSION,
  legalConsentMetadata,
} from '@procuremate/shared-types';
const getUser = vi.hoisted(() => vi.fn());
const bearerToken = vi.hoisted(() => vi.fn());
vi.mock('@/lib/supabase/server', () => ({
  bearerToken,
  createClient: () => Promise.resolve({ auth: { getUser } }),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  rateLimiters: { standard: {} },
}));
import { GET } from '../route';
const request = () =>
  new Request('http://test/api/mobile/auth/consent', {
    headers: { [MOBILE_API_VERSION_HEADER]: String(MOBILE_API_VERSION) },
  }) as NextRequest;
beforeEach(() => {
  vi.clearAllMocks();
  bearerToken.mockResolvedValue('token');
});
it.each([{}, legalConsentMetadata('old', '2026-09-01T00:00:00Z')])(
  'returns the server current version for an account needing consent',
  async (user_metadata) => {
    getUser.mockResolvedValue({ data: { user: { id: 'u1', user_metadata } } });
    const response = await GET(request());
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      ok: true,
      data: { userId: 'u1', accepted: false, version: LEGAL_CONSENT_VERSION },
    });
    expect(getUser).toHaveBeenCalledWith('token');
  },
);
it('returns the verified account acceptance and refuses unauthenticated or incompatible callers', async () => {
  getUser.mockResolvedValue({
    data: {
      user: {
        id: 'u1',
        user_metadata: legalConsentMetadata(LEGAL_CONSENT_VERSION, '2026-09-27T00:00:00Z'),
      },
    },
  });
  expect((await (await GET(request())).json()).data.accepted).toBe(true);
  expect(
    (await GET(new Request('http://test/api/mobile/auth/consent') as NextRequest)).status,
  ).toBe(409);
  bearerToken.mockResolvedValue(null);
  expect((await GET(request())).status).toBe(401);
});
