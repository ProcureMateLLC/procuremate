import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';

const {
  rpcMock,
  getSessionMock,
  checkRateLimitMock,
  requireUnlockedWorkspaceMock,
  scheduleRefreshMock,
} = vi.hoisted(() => ({
  rpcMock: vi.fn(),
  getSessionMock: vi.fn(),
  checkRateLimitMock: vi.fn(),
  requireUnlockedWorkspaceMock: vi.fn(),
  scheduleRefreshMock: vi.fn(),
}));

// The cookie-bound RLS client, NOT the service role: `auth.uid()` inside the RPC
// has to be the real reviewer, and the org scope has to be theirs.
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve({ rpc: rpcMock }),
}));
vi.mock('@/lib/auth/session', () => ({
  getSession: getSessionMock,
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: checkRateLimitMock,
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/billing/guard', () => ({
  requireUnlockedWorkspace: requireUnlockedWorkspaceMock,
}));
vi.mock('@/lib/notifications/review-alert', () => ({
  scheduleReviewNoticeRefresh: scheduleRefreshMock,
}));
vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { POST } from '../route';

const USER_ID = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const ORG_ID = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
const CAMERA_ID = '99999999-9999-4999-8999-999999999999';

function post(body: unknown, origin?: string) {
  const req = new Request('http://test/api/inference-results/dismiss-all', {
    method: 'POST',
    headers: { host: 'test', 'Content-Type': 'application/json', ...(origin ? { origin } : {}) },
    body: JSON.stringify(body),
  });
  return POST(req as unknown as NextRequest);
}

beforeEach(() => {
  rpcMock.mockReset();
  rpcMock.mockResolvedValue({ data: 676, error: null });
  checkRateLimitMock.mockReset();
  checkRateLimitMock.mockResolvedValue(null);
  getSessionMock.mockReset();
  getSessionMock.mockResolvedValue({ userId: USER_ID, organizationId: ORG_ID });
  requireUnlockedWorkspaceMock.mockReset().mockResolvedValue(null);
  scheduleRefreshMock.mockReset();
});

describe('POST /api/inference-results/dismiss-all', () => {
  it('refuses a locked workspace before dismissing any results', async () => {
    requireUnlockedWorkspaceMock.mockResolvedValueOnce(new Response(null, { status: 402 }));

    const response = await post({});

    expect(response.status).toBe(402);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('rejects a cross-origin mutation before authentication or RPC work', async () => {
    const response = await post({}, 'https://evil.example');

    expect(response.status).toBe(403);
    expect(getSessionMock).not.toHaveBeenCalled();
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('requires a session', async () => {
    getSessionMock.mockResolvedValue(null);

    const response = await post({});

    expect(response.status).toBe(401);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('dismisses the whole queue with ONE set-based RPC call and reports the count', async () => {
    // 743 rows must be one UPDATE, not 743 round trips racing a timeout.
    const response = await post({});
    const body = (await response.json()) as { ok: boolean; data: { dismissed: number } };

    expect(response.status).toBe(200);
    expect(body).toEqual({ ok: true, data: { dismissed: 676 } });
    expect(rpcMock).toHaveBeenCalledTimes(1);
    expect(rpcMock).toHaveBeenCalledWith('reject_all_inference_results', { p_camera: null });
  });

  it('scopes the sweep to one camera when asked', async () => {
    rpcMock.mockResolvedValue({ data: 12, error: null });

    const response = await post({ camera_id: CAMERA_ID });
    const body = (await response.json()) as { ok: boolean; data: { dismissed: number } };

    expect(body).toEqual({ ok: true, data: { dismissed: 12 } });
    expect(rpcMock).toHaveBeenCalledWith('reject_all_inference_results', { p_camera: CAMERA_ID });
  });

  it('422s a non-uuid camera id before it reaches Postgres', async () => {
    const response = await post({ camera_id: 'not-a-uuid' });

    expect(response.status).toBe(422);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('maps the RPC capability rejection to 403, not a server fault', async () => {
    rpcMock.mockResolvedValue({ data: null, error: { message: 'forbidden: capability' } });

    const response = await post({});

    expect(response.status).toBe(403);
  });

  it('500s an unprefixed database fault without leaking its message', async () => {
    rpcMock.mockResolvedValue({ data: null, error: { message: 'deadlock detected' } });

    const response = await post({});
    const body = (await response.json()) as { ok: boolean; error?: { message?: string } };

    expect(response.status).toBe(500);
    expect(body.ok).toBe(false);
    expect(body.error?.message ?? '').not.toContain('deadlock');
  });
});

describe('the review notice after Dismiss all', () => {
  it('is refreshed once for the session organization when something was dismissed', async () => {
    const res = await post({});
    expect(res.status).toBe(200);
    expect(scheduleRefreshMock).toHaveBeenCalledExactlyOnceWith(ORG_ID);
  });

  it('is left alone when nothing was left to dismiss', async () => {
    rpcMock.mockResolvedValue({ data: 0, error: null });
    const res = await post({});
    expect(res.status).toBe(200);
    expect(scheduleRefreshMock).not.toHaveBeenCalled();
  });

  it('is left alone when the sweep is refused', async () => {
    rpcMock.mockResolvedValue({ data: null, error: { message: 'forbidden: capability' } });
    const res = await post({});
    expect(res.status).toBe(403);
    expect(scheduleRefreshMock).not.toHaveBeenCalled();
  });

  it('is left alone when the body is refused', async () => {
    const res = await post({ camera_id: 'not-a-uuid' });
    expect(res.status).toBe(422);
    expect(scheduleRefreshMock).not.toHaveBeenCalled();
  });
});
