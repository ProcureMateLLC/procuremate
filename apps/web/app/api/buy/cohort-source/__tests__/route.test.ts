import { beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
const m = vi.hoisted(() => ({ session: vi.fn(), csrf: vi.fn(), limit: vi.fn(), rpc: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({ getSession: m.session }));
vi.mock('@/lib/supabase/server', () => ({ createClient: () => ({ rpc: m.rpc }) }));
vi.mock('@/lib/api/csrf', () => ({ assertSameOrigin: m.csrf }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: m.limit, rateLimiters: { standard: {} } }));
import { POST } from '../route';
const command = {
  action: 'revoke_business',
  organizationId: '00000000-0000-4000-8000-000000000001',
};
const req = (body: unknown = command) =>
  new NextRequest('http://localhost/api/buy/cohort-source', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
beforeEach(() => {
  vi.resetAllMocks();
  m.session.mockResolvedValue({ userId: 'fixture', role: 'owner' });
  m.rpc.mockResolvedValue({ data: { version: 1, receiptId: command.organizationId }, error: null });
});
it('uses the caller identity, leaving protected human capability enforcement in SQL', async () => {
  expect((await POST(req())).status).toBe(200);
  expect(m.rpc).toHaveBeenCalledWith('review_procurement_cohort_source_v1', { p_command: command });
  m.rpc.mockResolvedValue({ data: null, error: { code: '42501' } });
  expect((await POST(req())).status).toBe(403);
});
it('requires session, same-origin and rate limit before the protected writer', async () => {
  m.session.mockResolvedValue(null);
  expect((await POST(req())).status).toBe(401);
  m.session.mockResolvedValue({ userId: 'fixture' });
  m.csrf.mockReturnValue(new Response(null, { status: 403 }));
  expect((await POST(req())).status).toBe(403);
  expect(m.rpc).not.toHaveBeenCalled();
  m.csrf.mockReturnValue(null);
  m.limit.mockReturnValue(new Response(null, { status: 429 }));
  expect((await POST(req())).status).toBe(429);
});
it('rejects self-assigned authority, oversized bodies and stale receipts', async () => {
  expect((await POST(req({ ...command, trustedReviewer: true }))).status).toBe(422);
  expect((await POST(req({ junk: 'x'.repeat(4097) }))).status).toBe(413);
  m.rpc.mockResolvedValue({ data: null, error: { code: 'PT409' } });
  expect((await POST(req())).status).toBe(409);
});
