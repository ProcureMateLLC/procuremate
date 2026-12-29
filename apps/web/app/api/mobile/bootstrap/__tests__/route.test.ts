import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';
import type { NextRequest } from 'next/server';
import type { SessionContext } from '@/lib/auth/session';
import { AuthApiError } from '@supabase/supabase-js';
import { SESSION_UNAVAILABLE_MESSAGE } from '@/lib/auth/session-unavailable';

const sessionMock = vi.hoisted(() => vi.fn());
const createClientMock = vi.hoisted(() => vi.fn());
const bearerTokenMock = vi.hoisted(() => vi.fn());
const loadMobileBootstrapMock = vi.hoisted(() => vi.fn());
const loadMobileOnboardingStatusMock = vi.hoisted(() => vi.fn());
const checkRateLimitMock = vi.hoisted(() => vi.fn());
const standardLimiter = vi.hoisted(() => ({}));

vi.mock('@/lib/auth/session', () => ({
  getSession: sessionMock,
}));
vi.mock('@/lib/supabase/server', () => ({
  createClient: createClientMock,
  bearerToken: bearerTokenMock,
}));
vi.mock('@/lib/mobile/bootstrap-load', () => ({
  loadMobileBootstrap: loadMobileBootstrapMock,
}));
vi.mock('@/lib/mobile/onboarding-status-load', () => ({
  loadMobileOnboardingStatus: loadMobileOnboardingStatusMock,
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: checkRateLimitMock,
  rateLimiters: { standard: standardLimiter },
}));

import { GET } from '../route';

const session: SessionContext = {
  userId: 'user-1',
  email: 'alex@example.com',
  organizationId: 'org-from-session',
  organizationName: 'Harbor',
  vertical: 'homeless_shelter',
  role: 'staff',
};

const bootstrap = {
  apiVersion: MOBILE_API_VERSION,
  user: { id: 'user-1', email: 'alex@example.com' },
  organization: {
    id: 'org-from-session',
    name: 'Harbor',
    vertical: 'homeless_shelter',
  },
  role: 'staff',
  onboarding: { state: 'ready', organizationId: 'org-from-session' },
  capabilities: {
    review_decision: false,
    atomic_scan_commit: true,
    atomic_receiving: true,
    push_ios: false,
    request_actions: false,
    internal_transfer: false,
    web_handoff: true,
    invoice_approval: true,
  },
  unreadNotifications: 2,
  serverTime: '2026-07-28T12:00:00.000Z',
} as const;

function request(version?: string): NextRequest {
  return new Request('http://test/api/mobile/bootstrap', {
    headers: version === undefined ? undefined : { 'X-ProcureMate-Mobile-Version': version },
  }) as unknown as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  sessionMock.mockResolvedValue(session);
  bearerTokenMock.mockResolvedValue('access-token');
  createClientMock.mockResolvedValue({
    auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: 'user-1' } } }) },
    from: vi.fn(),
  });
  checkRateLimitMock.mockResolvedValue(null);
  loadMobileBootstrapMock.mockResolvedValue(bootstrap);
  loadMobileOnboardingStatusMock.mockResolvedValue({
    state: 'needs_onboarding',
    user: { id: 'user-1', email: 'alex@example.com' },
  });
});

describe('GET /api/mobile/bootstrap', () => {
  it('returns 503 without bootstrap reads when identity verification is temporarily unavailable', async () => {
    createClientMock.mockResolvedValue({
      auth: {
        getUser: vi.fn().mockResolvedValue({
          data: { user: null },
          error: new AuthApiError('Auth service unavailable', 503, 'unexpected_failure'),
        }),
      },
    });

    const response = await GET(request(String(MOBILE_API_VERSION)));

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: { message: SESSION_UNAVAILABLE_MESSAGE, code: 'session_unavailable' },
    });
    expect(sessionMock).not.toHaveBeenCalled();
    expect(checkRateLimitMock).not.toHaveBeenCalled();
    expect(loadMobileBootstrapMock).not.toHaveBeenCalled();
    expect(loadMobileOnboardingStatusMock).not.toHaveBeenCalled();
  });

  it('keeps a rejected bearer token unauthorized', async () => {
    createClientMock.mockResolvedValue({
      auth: {
        getUser: vi.fn().mockResolvedValue({
          data: { user: null },
          error: new AuthApiError('JWT is invalid', 401, 'bad_jwt'),
        }),
      },
    });

    const response = await GET(request(String(MOBILE_API_VERSION)));

    expect(response.status).toBe(401);
    expect(loadMobileBootstrapMock).not.toHaveBeenCalled();
  });

  it('returns 401 before version checks when there is no authenticated session', async () => {
    bearerTokenMock.mockResolvedValue(null);
    createClientMock.mockResolvedValue({
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user: null } }) },
      from: vi.fn(),
    });

    const response = await GET(request());

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: { message: 'Unauthorized', code: 'unauthorized' },
    });
    expect(createClientMock).not.toHaveBeenCalled();
    expect(loadMobileBootstrapMock).not.toHaveBeenCalled();
  });

  it('returns 409 mobile_version for an unsupported mobile bundle', async () => {
    const response = await GET(request('0'));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: {
        message: 'Update ProcureMate to continue',
        code: 'mobile_version',
      },
    });
    expect(loadMobileBootstrapMock).not.toHaveBeenCalled();
  });

  it('returns the bootstrap in the standard API envelope', async () => {
    const response = await GET(request(String(MOBILE_API_VERSION)));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, data: bootstrap });
  });

  it('passes the complete server-resolved session to the loader', async () => {
    const client = {
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: 'user-1' } } }) },
      from: vi.fn(),
    };
    createClientMock.mockResolvedValue(client);

    await GET(request(String(MOBILE_API_VERSION)));

    expect(checkRateLimitMock).toHaveBeenCalledWith(standardLimiter, 'user-1');
    expect(loadMobileBootstrapMock).toHaveBeenCalledWith(
      client,
      expect.objectContaining({
        userId: 'user-1',
        organizationId: 'org-from-session',
        organizationName: 'Harbor',
        vertical: 'homeless_shelter',
        role: 'staff',
      }),
      expect.any(String),
    );
  });

  it('returns onboarding bootstrap data for an authenticated user without a workspace', async () => {
    sessionMock.mockResolvedValue(null);

    const response = await GET(request(String(MOBILE_API_VERSION)));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      data: {
        user: { id: 'user-1' },
        organization: null,
        role: null,
        onboarding: { state: 'needs_onboarding' },
      },
    });
    expect(loadMobileBootstrapMock).not.toHaveBeenCalled();
  });

  it('rejects a ready onboarding record when the tenant session does not resolve', async () => {
    sessionMock.mockResolvedValue(null);
    loadMobileOnboardingStatusMock.mockResolvedValue({
      state: 'ready',
      organizationId: 'org-from-status',
    });

    const response = await GET(request(String(MOBILE_API_VERSION)));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: {
        message: 'Workspace access is unavailable',
        code: 'workspace_mismatch',
      },
    });
  });

  it('keeps authentication dependency failures inside the standard error envelope', async () => {
    createClientMock.mockRejectedValue(new Error('private auth dependency detail'));

    const response = await GET(request(String(MOBILE_API_VERSION)));

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: {
        message: 'Something went wrong on our end. Please try again.',
        code: 'internal',
      },
    });
  });
});
