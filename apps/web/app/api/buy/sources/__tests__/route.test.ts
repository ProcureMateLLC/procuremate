import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
const m = vi.hoisted(() => ({
  session: vi.fn(),
  client: vi.fn(),
  rpc: vi.fn(),
  csrf: vi.fn(),
  limit: vi.fn(),
  unlocked: vi.fn(),
  restock: vi.fn(),
}));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/auth/session', () => ({ getSession: m.session }));
vi.mock('@/lib/supabase/server', () => ({ createClient: m.client }));
vi.mock('@/lib/api/csrf', () => ({ assertSameOrigin: m.csrf }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: m.limit, rateLimiters: { standard: {} } }));
vi.mock('@/lib/billing/guard', () => ({ requireUnlockedWorkspace: m.unlocked }));
vi.mock('@/lib/buy/restock-preview-access', () => ({ requireRestockAccess: m.restock }));
import { GET } from '../route';
import { POST } from '../[id]/route';
const id = '00000000-0000-4000-8000-000000000001';
const request = (body: unknown) =>
  new NextRequest(`https://test/api/buy/sources/${id}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
const context = { params: Promise.resolve({ id }) };
beforeEach(() => {
  vi.resetAllMocks();
  m.session.mockResolvedValue({ userId: id, organizationId: id, role: 'owner' });
  m.client.mockResolvedValue({ rpc: m.rpc });
  m.rpc.mockResolvedValue({ data: [], error: null });
  m.csrf.mockReturnValue(null);
  for (const fn of [m.limit, m.unlocked, m.restock]) fn.mockResolvedValue(null);
});
describe('source routes', () => {
  it('requires authentication and owner/manager role', async () => {
    m.session.mockResolvedValue(null);
    expect((await GET()).status).toBe(401);
    expect((await POST(request({ action: 'pause' }), context)).status).toBe(401);
    m.session.mockResolvedValue({ role: 'staff' });
    expect((await GET()).status).toBe(403);
    expect((await POST(request({ action: 'pause' }), context)).status).toBe(403);
    expect(m.rpc).not.toHaveBeenCalled();
  });
  it('keeps pause/disconnect available when billing or Restock activation is locked', async () => {
    m.unlocked.mockResolvedValue(new Response(null, { status: 402 }));
    m.restock.mockResolvedValue(new Response(null, { status: 503 }));
    expect((await POST(request({ action: 'disconnect' }), context)).status).toBe(200);
    expect(m.unlocked).not.toHaveBeenCalled();
    expect(m.restock).not.toHaveBeenCalled();
    expect((await POST(request({ action: 'resume' }), context)).status).toBe(402);
    expect(m.rpc).toHaveBeenCalledTimes(1);
  });
  it('honors CSRF and rate limits before mutation', async () => {
    m.csrf.mockReturnValue(new Response(null, { status: 403 }));
    expect((await POST(request({ action: 'pause' }), context)).status).toBe(403);
    m.csrf.mockReturnValue(null);
    m.limit.mockResolvedValue(new Response(null, { status: 429 }));
    expect((await POST(request({ action: 'pause' }), context)).status).toBe(429);
    expect(m.rpc).not.toHaveBeenCalled();
  });
  it('does not treat database failure as an empty source list or leak backend details', async () => {
    m.rpc.mockResolvedValue({
      error: { code: '42P01', message: 'private diagnostic' },
      data: null,
    });
    const response = await GET();
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain('private diagnostic');
  });
  it('rejects tenant/credential inputs and maps SQL authorization refusal', async () => {
    expect((await POST(request({ action: 'resume', organizationId: id }), context)).status).toBe(
      422,
    );
    m.rpc.mockResolvedValue({ error: { code: '42501' }, data: null });
    expect((await POST(request({ action: 'pause' }), context)).status).toBe(403);
  });
});
