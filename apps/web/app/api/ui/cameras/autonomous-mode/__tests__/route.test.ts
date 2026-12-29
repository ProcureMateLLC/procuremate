import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  session: vi.fn(),
  csrf: vi.fn(),
  locked: vi.fn(),
  limited: vi.fn(),
}));
vi.mock('@/lib/auth/session', () => ({ getSession: mocks.session }));
vi.mock('@/lib/supabase/server', () => ({ createClient: () => ({ rpc: mocks.rpc }) }));
vi.mock('@/lib/api/csrf', () => ({ assertSameOrigin: mocks.csrf }));
vi.mock('@/lib/billing/guard', () => ({ requireUnlockedWorkspace: mocks.locked }));
vi.mock('@/lib/rate-limit', () => ({
  rateLimiters: { standard: {} },
  checkRateLimit: mocks.limited,
}));
vi.mock('@/lib/logger', () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), alert: vi.fn() },
}));
import { POST } from '../route';

const changedAt = '2026-10-22T20:31:00.000+00:00';

function post(body: unknown) {
  return new Request('https://example.test/api/ui/cameras/autonomous-mode', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}
async function errorOf(response: Response) {
  return ((await response.json()) as { error: { message: string; code: string } }).error;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.csrf.mockReturnValue(null);
  mocks.locked.mockResolvedValue(null);
  mocks.limited.mockResolvedValue(null);
  mocks.session.mockResolvedValue({ role: 'owner', userId: 'owner', organizationId: 'org' });
  mocks.rpc.mockResolvedValue({ data: { enabled: true, changed_at: changedAt }, error: null });
});

describe('POST /api/ui/cameras/autonomous-mode', () => {
  it('turns the mode on through the one guarded RPC', async () => {
    const response = await POST(post({ enabled: true }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, data: { enabled: true } });
    expect(mocks.rpc).toHaveBeenCalledWith('set_camera_autonomous_mode', { p_enabled: true });
  });

  it('lets a manager turn it off', async () => {
    mocks.session.mockResolvedValue({ role: 'manager', userId: 'm', organizationId: 'org' });
    mocks.rpc.mockResolvedValue({ data: { enabled: false, changed_at: changedAt }, error: null });
    const response = await POST(post({ enabled: false }));
    expect(await response.json()).toEqual({ ok: true, data: { enabled: false } });
    expect(mocks.rpc).toHaveBeenCalledWith('set_camera_autonomous_mode', { p_enabled: false });
  });

  it('refuses staff before the database is asked', async () => {
    mocks.session.mockResolvedValue({ role: 'staff', userId: 's', organizationId: 'org' });
    const response = await POST(post({ enabled: true }));
    expect(response.status).toBe(403);
    expect(await errorOf(response)).toEqual({
      message: 'Only an owner or manager can change this.',
      code: 'forbidden',
    });
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('requires a session', async () => {
    mocks.session.mockResolvedValue(null);
    expect((await POST(post({ enabled: true }))).status).toBe(401);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('refuses a cross-site request', async () => {
    mocks.csrf.mockReturnValue(new Response(null, { status: 403 }));
    expect((await POST(post({ enabled: true }))).status).toBe(403);
    expect(mocks.session).not.toHaveBeenCalled();
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('answers a rate limit without writing', async () => {
    mocks.limited.mockResolvedValue(new Response(null, { status: 429 }));
    expect((await POST(post({ enabled: true }))).status).toBe(429);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('accepts only one boolean', async () => {
    for (const body of [{}, { enabled: 'true' }, { enabled: true, mode: 'x' }, null]) {
      expect((await POST(post(body))).status).toBe(422);
    }
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('keeps a locked workspace from turning it on, but always lets it turn off', async () => {
    mocks.locked.mockResolvedValue(new Response(null, { status: 402 }));
    expect((await POST(post({ enabled: true }))).status).toBe(402);
    expect(mocks.rpc).not.toHaveBeenCalled();

    mocks.rpc.mockResolvedValue({ data: { enabled: false, changed_at: changedAt }, error: null });
    expect((await POST(post({ enabled: false }))).status).toBe(200);
    expect(mocks.rpc).toHaveBeenCalledWith('set_camera_autonomous_mode', { p_enabled: false });
  });

  it("says the database's refusal plainly", async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { message: 'forbidden: capability' } });
    const response = await POST(post({ enabled: true }));
    expect(response.status).toBe(403);
    expect((await errorOf(response)).message).toBe('Only an owner or manager can change this.');
  });

  it('treats an unknown database fault or an off-contract answer as a server error', async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { message: 'deadlock detected' } });
    expect((await POST(post({ enabled: true }))).status).toBe(500);
    mocks.rpc.mockResolvedValue({ data: { enabled: 'yes' }, error: null });
    expect((await POST(post({ enabled: true }))).status).toBe(500);
  });
});
