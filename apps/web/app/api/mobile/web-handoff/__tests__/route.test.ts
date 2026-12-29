import { NextRequest } from 'next/server';
import type { SessionContext } from '@/lib/auth/session';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';
import { resetEnvCache } from '@/lib/env';
import { verifyMobileWebHandoff } from '@/lib/mobile/web-handoff';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  checkRateLimit: vi.fn(),
}));
const limiter = vi.hoisted(() => ({}));

vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: limiter },
}));

import { GET } from '../route';

const manager: SessionContext = {
  userId: 'user-1',
  email: 'alex@example.com',
  organizationId: 'org-1',
  organizationName: 'Harbor',
  vertical: 'homeless_shelter',
  role: 'manager',
};

function request(
  destination: string,
  version = String(MOBILE_API_VERSION),
  resourceId?: string,
): NextRequest {
  const params = new URLSearchParams({ destination });
  if (resourceId !== undefined) params.set('resourceId', resourceId);
  return new NextRequest(
    `https://www.procuremateai.com/api/mobile/web-handoff?${params.toString()}`,
    { headers: { 'X-ProcureMate-Mobile-Version': version } },
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('MOBILE_WEB_HANDOFF_SECRET', 'test-mobile-web-handoff-secret');
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://www.procuremateai.com');
  resetEnvCache();
  mocks.getSession.mockResolvedValue(manager);
  mocks.checkRateLimit.mockResolvedValue(null);
});

describe('GET /api/mobile/web-handoff', () => {
  it('authenticates and versions before issuing an assertion', async () => {
    mocks.getSession.mockResolvedValueOnce(null);
    expect((await GET(request('camera'))).status).toBe(401);

    mocks.getSession.mockResolvedValue(manager);
    expect((await GET(request('camera', '0'))).status).toBe(409);
  });

  it('binds the assertion to the authenticated user and workspace', async () => {
    const response = await GET(request('locations'));

    expect(response.status).toBe(200);
    expect(mocks.checkRateLimit).toHaveBeenCalledWith(limiter, 'user-1');
    const body = (await response.json()) as { data: { url: string } };
    const url = new URL(body.data.url);
    expect(url.origin).toBe('https://www.procuremateai.com');
    expect(url.pathname).toBe('/mobile-continue');
    expect(verifyMobileWebHandoff(url.searchParams.get('token'))).toMatchObject({
      userId: 'user-1',
      organizationId: 'org-1',
      destination: 'locations',
    });
  });

  it('refuses the deleted invoice web pages as a hand-off target', async () => {
    const invoiceId = '11111111-1111-4111-8111-111111111111';

    expect((await GET(request('invoice', String(MOBILE_API_VERSION), invoiceId))).status).toBe(422);
    expect((await GET(request('invoices', String(MOBILE_API_VERSION)))).status).toBe(422);
    expect((await GET(request('invoices-upload', String(MOBILE_API_VERSION)))).status).toBe(422);
  });

  it('refuses the destinations the handheld never requests', async () => {
    // Dropped 2026-09-02: no screen ever asked for the import page, and the
    // Profile AI-usage tile reads /api/ai-usage directly. A manager asking
    // for either now gets a 422, not a signed URL.
    expect((await GET(request('inventory-import'))).status).toBe(422);
    expect((await GET(request('settings-ai-usage'))).status).toBe(422);
  });

  it('uses the configured canonical origin instead of a spoofed request host', async () => {
    const spoofed = new NextRequest(
      'https://attacker.example/api/mobile/web-handoff?destination=locations',
      {
        headers: {
          'X-ProcureMate-Mobile-Version': String(MOBILE_API_VERSION),
          'x-forwarded-host': 'attacker.example',
        },
      },
    );

    const response = await GET(spoofed);
    const body = (await response.json()) as { data: { url: string } };

    expect(new URL(body.data.url).origin).toBe('https://www.procuremateai.com');
  });

  it('rejects unknown destinations and staff-only privilege escalation', async () => {
    expect((await GET(request('https://evil.example'))).status).toBe(422);

    mocks.getSession.mockResolvedValue({ ...manager, role: 'staff' });
    const response = await GET(request('settings-notifications'));
    expect(response.status).toBe(403);
  });

  it('honors the shared rate limit before signing', async () => {
    mocks.checkRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));

    expect((await GET(request('camera'))).status).toBe(429);
  });
});
