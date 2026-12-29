import { beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
const m = vi.hoisted(() => ({
  session: vi.fn(),
  client: vi.fn(),
  service: vi.fn(),
  csrf: vi.fn(),
  limit: vi.fn(),
  locked: vi.fn(),
  gate: vi.fn(),
  available: vi.fn(),
  capture: vi.fn(),
  config: vi.fn(),
  load: vi.fn(),
  store: vi.fn(),
  begin: vi.fn(),
  finish: vi.fn(),
  control: vi.fn(),
  revoke: vi.fn(),
}));
vi.mock('@/lib/auth/session', () => ({ getSession: m.session }));
vi.mock('@/lib/supabase/server', () => ({ createClient: m.client }));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: m.service }));
vi.mock('@/lib/api/csrf', () => ({ assertSameOrigin: m.csrf }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: m.limit, rateLimiters: { standard: {} } }));
vi.mock('@/lib/billing/guard', () => ({ requireUnlockedWorkspace: m.locked }));
vi.mock('@/lib/buy/restock-preview-access', () => ({ requireRestockAccess: m.gate }));
vi.mock('@/lib/pos/square/config', () => ({
  squareAvailable: m.available,
  squareCaptureAvailable: m.capture,
  squareConfig: m.config,
}));
vi.mock('@/lib/pos/square/source-store', () => ({
  loadSquareConnections: m.load,
  squareAuthorizationStore: m.store,
  revokeSquareSource: m.revoke,
}));
vi.mock('@/lib/pos/square/oauth', () => ({
  beginSquareAuthorization: m.begin,
  finishSquareAuthorization: m.finish,
}));
vi.mock('@/lib/pos/square/sync-store', () => ({ controlSquareSource: m.control }));
import { GET, POST } from '../route';
import { GET as callback } from '../callback/route';
import { POST as control } from '../[id]/route';
import { SquareConnectionError } from '@/lib/pos/square/connection-contracts';
const id = '11111111-1111-4111-8111-111111111111',
  state = 'a'.repeat(43),
  context = { params: Promise.resolve({ id }) };
const request = (body: unknown) =>
  new NextRequest('https://app.example.test/api/pos/square', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
beforeEach(() => {
  vi.resetAllMocks();
  m.session.mockResolvedValue({ userId: id, organizationId: id, role: 'owner' });
  m.client.mockResolvedValue({});
  m.service.mockReturnValue({});
  for (const f of [m.csrf, m.limit, m.locked, m.gate]) f.mockResolvedValue(null);
  m.csrf.mockReturnValue(null);
  m.available.mockReturnValue(true);
  m.capture.mockReturnValue(false);
  m.config.mockReturnValue({ environment: 'sandbox' });
  m.load.mockResolvedValue([]);
  m.store.mockReturnValue({});
  m.begin.mockResolvedValue({
    authorizationUrl: 'https://connect.squareupsandbox.com/oauth2/authorize',
    cookie: {
      name: `pm-square-${state}`,
      value: 'synthetic',
      httpOnly: true,
      sameSite: 'lax',
      secure: true,
      path: '/api/pos/square/callback',
      maxAge: 600,
    },
  });
});
it('rejects missing authentication and staff before source reads or writes', async () => {
  m.session.mockResolvedValue(null);
  expect((await GET()).status).toBe(401);
  expect((await POST(request({}))).status).toBe(401);
  m.session.mockResolvedValue({ userId: id, role: 'staff' });
  expect((await GET()).status).toBe(403);
  expect((await POST(request({}))).status).toBe(403);
  expect((await control(request({ action: 'disconnect' }), context)).status).toBe(403);
  expect(m.load).not.toHaveBeenCalled();
  expect(m.begin).not.toHaveBeenCalled();
  expect(m.control).not.toHaveBeenCalled();
});
it('retains CSRF, capability, billing and rollout barriers before authorization', async () => {
  m.csrf.mockReturnValueOnce(new Response(null, { status: 403 }));
  expect((await POST(request({}))).status).toBe(403);
  m.locked.mockResolvedValueOnce(new Response(null, { status: 402 }));
  expect((await POST(request({}))).status).toBe(402);
  m.gate.mockResolvedValueOnce(new Response(null, { status: 403 }));
  expect((await POST(request({}))).status).toBe(403);
  expect(m.begin).not.toHaveBeenCalled();
});
it('returns only source metadata and secure authorization cookie', async () => {
  const get = await GET();
  expect(await get.json()).toEqual({
    ok: true,
    data: { available: true, captureAvailable: false, environment: 'sandbox', connections: [] },
  });
  const started = await POST(request({}));
  expect(started.status).toBe(200);
  expect(started.headers.get('set-cookie')).toContain('HttpOnly');
  expect(started.headers.get('cache-control')).toBe('no-store');
});
it('allows disconnect when rollout or billing blocks capture, but not resume', async () => {
  m.locked.mockResolvedValue(new Response(null, { status: 402 }));
  m.gate.mockResolvedValue(new Response(null, { status: 403 }));
  expect((await control(request({ action: 'disconnect' }), context)).status).toBe(200);
  expect(m.control).toHaveBeenCalledWith({}, id, 'disconnect');
  expect((await control(request({ action: 'resume' }), context)).status).toBe(402);
});
it('never logs or reflects callback codes, errors or return URLs, and clears only its cookie', async () => {
  m.finish.mockRejectedValue(new SquareConnectionError('invalid_state'));
  const response = await callback(
    new NextRequest(
      `https://app.example.test/api/pos/square/callback?state=${state}&code=DO_NOT_REFLECT&returnTo=https://attacker.example`,
      { headers: { cookie: `pm-square-${state}=synthetic` } },
    ),
  );
  expect(response.status).toBe(303);
  expect(response.headers.get('location')).toBe(
    '/settings/purchasing?square=invalid_state#square-connection',
  );
  expect(response.headers.get('location')).not.toContain('DO_NOT_REFLECT');
  expect(response.headers.get('referrer-policy')).toBe('no-referrer');
  expect(response.headers.get('set-cookie')).toContain(`pm-square-${state}=`);
});

it('retries quarantined revocation even when rollout and billing are disabled, after tenant control', async () => {
  m.load.mockResolvedValue([{ id, status: 'revocation_pending' }]);
  m.locked.mockResolvedValue(new Response(null, { status: 402 }));
  m.gate.mockResolvedValue(new Response(null, { status: 403 }));
  expect((await control(request({ action: 'retry' }), context)).status).toBe(200);
  expect(m.control).toHaveBeenCalledWith({}, id, 'disconnect');
  expect(m.revoke).toHaveBeenCalledOnce();
  expect(m.config).toHaveBeenCalledWith(true);
});
