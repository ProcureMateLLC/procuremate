import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';
import type { NextRequest } from 'next/server';
import { buildMobileBootstrap } from '@/lib/mobile/bootstrap';

const mocks = vi.hoisted(() => ({
  redisLimit: vi.fn(),
  user: vi.fn(),
  session: vi.fn(),
  load: vi.fn(),
}));

vi.mock('@upstash/redis', () => ({ Redis: class {} }));
vi.mock('@upstash/ratelimit', () => ({
  Ratelimit: class {
    static slidingWindow = vi.fn();
    limit = mocks.redisLimit;
  },
}));
vi.mock('@/lib/logger', () => ({
  logger: { alert: vi.fn(), error: vi.fn(), warn: vi.fn() },
}));
vi.mock('@/lib/auth/session', () => ({ getSession: mocks.session }));
vi.mock('@/lib/supabase/server', () => ({
  bearerToken: () => Promise.resolve('access-token'),
  createClient: () => Promise.resolve({ auth: { getUser: mocks.user } }),
}));
vi.mock('@/lib/mobile/bootstrap-load', () => ({ loadMobileBootstrap: mocks.load }));
vi.mock('@/lib/mobile/onboarding-status-load', () => ({
  loadMobileOnboardingStatus: vi.fn(),
}));

const workspace = {
  userId: 'user-1',
  email: 'alex@example.com',
  displayName: 'Alex',
  organizationId: 'org-1',
  organizationName: 'Harbor',
  vertical: 'homeless_shelter',
  role: 'staff',
} as const;
const bootstrap = buildMobileBootstrap({
  ...workspace,
  onboarding: { state: 'ready', organizationId: workspace.organizationId },
  unreadNotifications: 0,
  now: '2026-09-20T17:07:00.000Z',
});

function request(version: number = MOBILE_API_VERSION): NextRequest {
  return new Request('https://example.com/api/mobile/bootstrap', {
    headers: { 'X-ProcureMate-Mobile-Version': String(version) },
  }) as NextRequest;
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('VERCEL_ENV', 'production');
  vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://redis.example.com');
  vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 'test-token');
  mocks.redisLimit.mockRejectedValue(new Error('ERR max requests limit exceeded. Limit: 500000'));
  mocks.user.mockResolvedValue({ data: { user: { id: workspace.userId } } });
  mocks.session.mockResolvedValue(workspace);
  mocks.load.mockResolvedValue(bootstrap);
});

afterEach(() => vi.unstubAllEnvs());

it('loads the authenticated workspace through the real limiter during a Redis quota outage', async () => {
  const { GET } = await import('../route');
  const response = await GET(request());
  expect(response.status).toBe(200);
  await expect(response.json()).resolves.toEqual({ ok: true, data: bootstrap });
  expect(mocks.load).toHaveBeenCalledWith(expect.anything(), workspace, expect.any(String));
  expect(mocks.redisLimit).toHaveBeenCalledWith(workspace.userId);
});

it('still rejects an unauthenticated caller before using the fallback', async () => {
  mocks.user.mockResolvedValue({ data: { user: null } });
  const { GET } = await import('../route');
  expect((await GET(request())).status).toBe(401);
  expect(mocks.redisLimit).not.toHaveBeenCalled();
  expect(mocks.load).not.toHaveBeenCalled();
});

it('still rejects an unsupported mobile version during the outage', async () => {
  const { GET } = await import('../route');
  expect((await GET(request(0))).status).toBe(409);
  expect(mocks.redisLimit).not.toHaveBeenCalled();
  expect(mocks.load).not.toHaveBeenCalled();
});

it('still rejects a workspace session belonging to another user', async () => {
  mocks.session.mockResolvedValue({ ...workspace, userId: 'other-user' });
  const { GET } = await import('../route');
  expect((await GET(request())).status).toBe(403);
  expect(mocks.load).not.toHaveBeenCalled();
});
