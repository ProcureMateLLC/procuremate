import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SessionUnavailableError,
  SESSION_UNAVAILABLE_MESSAGE,
} from '@/lib/auth/session-unavailable';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  createClient: vi.fn(),
  checkRateLimit: vi.fn(),
  loadNotifications: vi.fn(),
}));
vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/notifications/feed-load', () => ({ loadNotifications: mocks.loadNotifications }));

import { GET } from '../route';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSession.mockResolvedValue({ userId: 'user-1', organizationId: 'org-1' });
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.createClient.mockResolvedValue({});
  mocks.loadNotifications.mockResolvedValue([]);
});

describe('Desktop and web notification feed', () => {
  it('returns 503 for unavailable verification without reporting a signed-out session', async () => {
    mocks.getSession.mockRejectedValue(new SessionUnavailableError(new Error('auth unavailable')));

    const response = await GET();

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: { code: 'session_unavailable', message: SESSION_UNAVAILABLE_MESSAGE },
    });
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
    expect(mocks.loadNotifications).not.toHaveBeenCalled();
  });

  it('keeps 401 for a genuinely signed-out device', async () => {
    mocks.getSession.mockResolvedValue(null);
    const response = await GET();
    expect(response.status).toBe(401);
    expect(mocks.loadNotifications).not.toHaveBeenCalled();
  });

  it('keeps the account-scoped notification feed contract', async () => {
    const response = await GET();
    expect(response.status).toBe(200);
    expect(mocks.loadNotifications).toHaveBeenCalledWith({}, 'org-1', 'user-1');
    await expect(response.json()).resolves.toEqual({ ok: true, data: { items: [] } });
  });
});
