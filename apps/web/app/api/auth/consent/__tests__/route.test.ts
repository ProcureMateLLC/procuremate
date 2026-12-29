import { beforeEach, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';
import { LEGAL_CONSENT_VERSION, legalConsentMetadata } from '@procuremate/shared-types';

const getUser = vi.hoisted(() => vi.fn());
const updateUser = vi.hoisted(() => vi.fn());
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve({ auth: { getUser, updateUser } }),
}));
vi.mock('@/lib/rate-limit', () => ({
  rateLimiters: { standard: {} },
  checkRateLimit: () => Promise.resolve(null),
}));
import { POST } from '../route';

function request(
  body: unknown = { accepted: true, version: LEGAL_CONSENT_VERSION },
  origin?: string,
) {
  return new Request('http://test/api/auth/consent', {
    method: 'POST',
    headers: { host: 'test', 'content-type': 'application/json', ...(origin ? { origin } : {}) },
    body: JSON.stringify(body),
  }) as NextRequest;
}
beforeEach(() => {
  vi.clearAllMocks();
  getUser.mockResolvedValue({ data: { user: { id: 'user-1', user_metadata: {} } } });
  updateUser.mockResolvedValue({ error: null });
});
it('persists acceptance through the authenticated account with the server time', async () => {
  const response = await POST(request());
  expect(response.status).toBe(200);
  expect(updateUser).toHaveBeenCalledWith({
    data: { legal_consent: { version: LEGAL_CONSENT_VERSION, accepted_at: expect.any(String) } },
  });
  expect(Date.parse(updateUser.mock.calls[0]![0].data.legal_consent.accepted_at)).toBeGreaterThan(
    0,
  );
});
it('makes a retry a no-op without overwriting the first accepted timestamp', async () => {
  getUser.mockResolvedValue({
    data: {
      user: {
        id: 'user-1',
        user_metadata: legalConsentMetadata(LEGAL_CONSENT_VERSION, '2026-09-27T00:00:00Z'),
      },
    },
  });
  expect((await POST(request())).status).toBe(200);
  expect(updateUser).not.toHaveBeenCalled();
});
it.each([
  { accepted: false, version: LEGAL_CONSENT_VERSION },
  { accepted: true, version: LEGAL_CONSENT_VERSION, userId: 'other' },
])('rejects unchecked consent and attempts to choose another account', async (body) => {
  expect((await POST(request(body))).status).toBe(422);
  expect(updateUser).not.toHaveBeenCalled();
});
it('rejects stale policy versions and cross-origin requests', async () => {
  expect((await POST(request({ accepted: true, version: 'old' }))).status).toBe(409);
  expect((await POST(request(undefined, 'https://evil.example'))).status).toBe(403);
  expect(updateUser).not.toHaveBeenCalled();
});
it('does not report acceptance when saving fails or the session is missing', async () => {
  updateUser.mockResolvedValue({ error: new Error('failure') });
  expect((await POST(request())).status).toBe(503);
  getUser.mockResolvedValue({ data: { user: null } });
  expect((await POST(request())).status).toBe(401);
});

it('rejects an oversized body before parsing it', async () => {
  expect((await POST(request({ accepted: true, version: 'x'.repeat(2048) }))).status).toBe(413);
  expect(updateUser).not.toHaveBeenCalled();
});
