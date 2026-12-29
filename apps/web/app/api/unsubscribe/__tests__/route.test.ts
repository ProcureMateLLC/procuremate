// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

const {
  createServiceRoleClientMock,
  checkRateLimitMock,
  getEnvMock,
  updateMock,
  eqMock,
  selectMock,
} = vi.hoisted(() => {
  // update(...).eq('id', org).eq(column, true).select('id')
  const select = vi.fn();
  const eq = vi.fn();
  eq.mockImplementation(() => ({ eq, select }));
  const update = vi.fn(() => ({ eq }));
  return {
    createServiceRoleClientMock: vi.fn(),
    checkRateLimitMock: vi.fn(),
    getEnvMock: vi.fn(),
    updateMock: update,
    eqMock: eq,
    selectMock: select,
  };
});

vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: createServiceRoleClientMock }));
vi.mock('@/lib/rate-limit', () => ({
  rateLimiters: { webhook: {} },
  checkRateLimit: checkRateLimitMock,
  getClientIp: () => '1.2.3.4',
}));
vi.mock('@/lib/env', () => ({ getEnv: getEnvMock }));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
const { scheduleLowStockRefreshMock } = vi.hoisted(() => ({
  scheduleLowStockRefreshMock: vi.fn(),
}));
vi.mock('@/lib/notifications/low-stock-alert', () => ({
  scheduleLowStockRefresh: scheduleLowStockRefreshMock,
}));

import { GET, POST } from '../route';
import { signUnsubscribeToken } from '@/lib/email/unsubscribe-token';

const APP_URL = 'https://app.procuremateai.com';

function makeReq(method: 'GET' | 'POST', token?: string): NextRequest {
  const url = token
    ? `http://test/api/unsubscribe?token=${encodeURIComponent(token)}`
    : 'http://test/api/unsubscribe';
  return new Request(url, { method }) as unknown as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  checkRateLimitMock.mockResolvedValue(null);
  getEnvMock.mockReturnValue({
    UNSUBSCRIBE_TOKEN_SECRET: 'route-test-secret-aaaaaaaaaaaa',
    NEXT_PUBLIC_APP_URL: APP_URL,
  });
  // The switch was on, so the update turned it off and returned the row.
  selectMock.mockResolvedValue({ data: [{ id: 'org-A' }], error: null });
  createServiceRoleClientMock.mockReturnValue({ from: () => ({ update: updateMock }) });
});

describe('POST /api/unsubscribe (RFC 8058 one-click)', () => {
  it('verifies the token and flips the matching pref off, returning 200', async () => {
    const token = signUnsubscribeToken({ orgId: 'org-A', category: 'daily_summary' });
    const res = await POST(makeReq('POST', token));
    expect(res.status).toBe(200);
    expect(updateMock).toHaveBeenCalledWith({ notify_daily_summary: false });
    expect(eqMock).toHaveBeenCalledWith('id', 'org-A');
    const body = (await res.json()) as { ok: boolean; data: { unsubscribed: boolean } };
    expect(body.ok).toBe(true);
    expect(body.data.unsubscribed).toBe(true);
    // Only the low-stock switch has rows to clear.
    expect(scheduleLowStockRefreshMock).not.toHaveBeenCalled();
  });

  it('clears everyone’s low-stock rows after a low-stock unsubscribe', async () => {
    const token = signUnsubscribeToken({ orgId: 'org-A', category: 'low_stock' });
    const res = await POST(makeReq('POST', token));
    expect(res.status).toBe(200);
    expect(updateMock).toHaveBeenCalledWith({ notify_low_stock: false });
    expect(scheduleLowStockRefreshMock).toHaveBeenCalledWith('org-A');
  });

  // The retired 'notifications' catch-all silenced all four prefs at once. No
  // sender ever minted it, so it could only ever be reached by a forged token —
  // and one click of a link nobody sent should not be able to turn the whole
  // product's alerting off. Each category now silences exactly its own stream.
  it('silences only the category it names, never the others', async () => {
    const token = signUnsubscribeToken({ orgId: 'org-A', category: 'camera_offline' });
    const res = await POST(makeReq('POST', token));
    expect(res.status).toBe(200);
    expect(updateMock).toHaveBeenCalledWith({ notify_camera_offline: false });
  });

  it('returns a graceful 400 for an invalid token and never writes', async () => {
    const res = await POST(makeReq('POST', 'garbage.token'));
    expect(res.status).toBe(400);
    expect(updateMock).not.toHaveBeenCalled();
    expect(scheduleLowStockRefreshMock).not.toHaveBeenCalled();
    const body = (await res.json()) as { ok: boolean; error: { code: string } };
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe('invalid_token');
  });

  it('returns a graceful 400 when no token is supplied', async () => {
    const res = await POST(makeReq('POST'));
    expect(res.status).toBe(400);
    expect(updateMock).not.toHaveBeenCalled();
  });
});

describe('GET /api/unsubscribe (human click)', () => {
  it('flips the pref and renders a branded confirmation page', async () => {
    const token = signUnsubscribeToken({ orgId: 'org-A', category: 'low_stock' });
    const res = await GET(makeReq('GET', token));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(updateMock).toHaveBeenCalledWith({ notify_low_stock: false });
    const html = await res.text();
    expect(html).toContain("You're unsubscribed");
    // The switch is the organization's, and it silences more than email.
    expect(html).toContain('Low-stock alerts are now off for everyone in your organization');
    expect(html).toContain('no bell notices and no Desktop banners');
    expect(html).toContain('An owner or manager can turn them back on');
    // Offers a route back to re-enable.
    expect(html).toContain(`${APP_URL}/settings/notifications`);
    expect(scheduleLowStockRefreshMock).toHaveBeenCalledWith('org-A');
  });

  it('turns off only a switch that is on, and refreshes nothing on a repeat click', async () => {
    selectMock.mockResolvedValue({ data: [], error: null });
    const token = signUnsubscribeToken({ orgId: 'org-A', category: 'low_stock' });
    const res = await GET(makeReq('GET', token));
    expect(res.status).toBe(200);
    expect(eqMock).toHaveBeenCalledWith('notify_low_stock', true);
    expect(await res.text()).toContain("You're unsubscribed");
    expect(scheduleLowStockRefreshMock).not.toHaveBeenCalled();
  });

  it('keeps the email wording for the email-only streams', async () => {
    const token = signUnsubscribeToken({ orgId: 'org-A', category: 'camera_offline' });
    const html = await (await GET(makeReq('GET', token))).text();
    expect(html).toContain('will no longer receive camera-offline alert emails');
    expect(html).not.toContain('bell');
  });

  it('renders a graceful page (400) for an invalid token without writing', async () => {
    const res = await GET(makeReq('GET', 'nope'));
    expect(res.status).toBe(400);
    expect(updateMock).not.toHaveBeenCalled();
    const html = await res.text();
    expect(html).toContain('no longer valid');
    // No stack trace / raw error ever reaches the page.
    expect(html.toLowerCase()).not.toContain('error:');
  });

  it('surfaces a graceful 500 page when the DB update faults, hiding the detail', async () => {
    selectMock.mockResolvedValueOnce({ data: null, error: { message: 'boom: constraint pk_x' } });
    const token = signUnsubscribeToken({ orgId: 'org-A', category: 'daily_summary' });
    const res = await GET(makeReq('GET', token));
    expect(res.status).toBe(500);
    const html = await res.text();
    expect(html).toContain('Something went wrong');
    expect(html).not.toContain('boom');
    expect(scheduleLowStockRefreshMock).not.toHaveBeenCalled();
  });
});
