import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
const m = vi.hoisted(() => ({
  session: vi.fn(),
  client: vi.fn(),
  service: vi.fn(),
  rpc: vi.fn(),
  csrf: vi.fn(),
  limit: vi.fn(),
  unlocked: vi.fn(),
  restock: vi.fn(),
  begin: vi.fn(),
  finish: vi.fn(),
  config: vi.fn(),
  available: vi.fn(),
  connections: vi.fn(),
  stores: vi.fn(),
  lifecycle: vi.fn(),
}));
vi.mock('@/lib/auth/session', () => ({ getSession: m.session }));
vi.mock('@/lib/supabase/server', () => ({ createClient: m.client }));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: m.service }));
vi.mock('@/lib/api/csrf', () => ({ assertSameOrigin: m.csrf }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: m.limit, rateLimiters: { standard: {} } }));
vi.mock('@/lib/billing/guard', () => ({ requireUnlockedWorkspace: m.unlocked }));
vi.mock('@/lib/buy/restock-preview-access', () => ({ requireRestockAccess: m.restock }));
vi.mock('@/lib/mailbox/gmail/oauth', () => ({
  beginGmailAuthorization: m.begin,
  finishGmailAuthorization: m.finish,
}));
vi.mock('@/lib/mailbox/gmail/config', () => ({
  gmailConfig: m.config,
  gmailAvailable: m.available,
}));
vi.mock('@/lib/mailbox/gmail/source-store', () => ({
  loadGmailConnections: m.connections,
  gmailAuthorizationStores: m.stores,
  gmailSourceLifecycle: m.lifecycle,
}));
vi.mock('@/lib/mailbox/gmail/lifecycle', () => ({ disconnectGmail: vi.fn() }));
import { GmailError } from '@/lib/mailbox/gmail/contracts';
import { config, consent, session, connectionId } from '@/lib/mailbox/gmail/__tests__/fixture';
import { GET, POST } from '../route';
import { GET as callback } from '../callback/route';
import { POST as action } from '../[id]/route';
const state = 'a'.repeat(43),
  verifier = 'b'.repeat(43);
const cookie = {
  name: `pm-gmail-${state}`,
  value: verifier,
  httpOnly: true,
  secure: true,
  sameSite: 'lax',
  path: '/api/mailbox/gmail/callback',
  maxAge: 600,
};
const request = (body: unknown) =>
  new NextRequest('https://app.example.test/api/mailbox/gmail', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
const context = { params: Promise.resolve({ id: connectionId }) };
const connection = {
  connectionId,
  organizationId: session.organizationId,
  mailbox: 'accounts@example.test',
  status: 'active',
  consent,
};
beforeEach(() => {
  vi.resetAllMocks();
  m.session.mockResolvedValue(session);
  m.client.mockResolvedValue({ rpc: m.rpc });
  m.service.mockReturnValue({ rpc: m.rpc });
  m.rpc.mockResolvedValue({ data: null, error: null });
  m.config.mockReturnValue(config);
  m.available.mockReturnValue(true);
  m.connections.mockResolvedValue([]);
  m.stores.mockReturnValue({ states: {}, sink: {} });
  m.csrf.mockReturnValue(null);
  for (const f of [m.limit, m.unlocked, m.restock]) f.mockResolvedValue(null);
  m.begin.mockResolvedValue({
    authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=fixture',
    cookie,
  });
});
describe('native Gmail route boundaries (provider/store doubles)', () => {
  it('requires an active owner/manager before any connection operation', async () => {
    m.session.mockResolvedValue(null);
    expect((await POST(request(consent))).status).toBe(401);
    m.session.mockResolvedValue({ ...session, role: 'staff' });
    expect((await POST(request(consent))).status).toBe(403);
    expect((await GET()).status).toBe(403);
    expect((await action(request({ action: 'disconnect' }), context)).status).toBe(403);
    expect(m.client).not.toHaveBeenCalled();
    expect(m.begin).not.toHaveBeenCalled();
  });
  it('checks CSRF, rate limits, billing and feature availability before start', async () => {
    m.csrf.mockReturnValue(new Response(null, { status: 403 }));
    expect((await POST(request(consent))).status).toBe(403);
    m.csrf.mockReturnValue(null);
    m.limit.mockResolvedValue(new Response(null, { status: 429 }));
    expect((await POST(request(consent))).status).toBe(429);
    m.limit.mockResolvedValue(null);
    m.unlocked.mockResolvedValue(new Response(null, { status: 402 }));
    expect((await POST(request(consent))).status).toBe(402);
    m.unlocked.mockResolvedValue(null);
    m.restock.mockResolvedValue(new Response(null, { status: 503 }));
    expect((await POST(request(consent))).status).toBe(503);
    expect(m.begin).not.toHaveBeenCalled();
  });
  it('sets an HttpOnly verifier and exposes only Google authorization URL', async () => {
    const response = await POST(request(consent));
    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain(verifier);
    expect(response.headers.get('set-cookie')).toContain('HttpOnly');
    expect(response.headers.get('set-cookie')).toContain('SameSite=lax');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(m.begin).toHaveBeenCalledWith(session, config, consent, expect.anything());
  });
  it('uses a fixed callback destination and clears the verifier on every valid-state result', async () => {
    m.finish.mockResolvedValue(connection);
    const req = new NextRequest(
      `https://app.example.test/api/mailbox/gmail/callback?state=${state}&code=private-code&returnTo=https://attacker.example`,
      { headers: { Cookie: `pm-gmail-${state}=${verifier}` } },
    );
    const response = await callback(req);
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(
      '/settings/purchasing?mailbox=connected#gmail-mailbox',
    );
    expect(response.headers.get('set-cookie')).toContain('Max-Age=0');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(m.finish).toHaveBeenCalledWith(
      session,
      config,
      expect.objectContaining({ state, code: 'private-code' }),
      verifier,
      {},
      {},
    );
    m.finish.mockRejectedValue(new GmailError('invalid_state'));
    expect((await callback(req)).headers.get('location')).toContain('mailbox=invalid_state');
    m.finish.mockRejectedValue(new Error('sensitive upstream payload'));
    const failed = await callback(req);
    expect(failed.headers.get('location')).toContain('mailbox=unavailable');
    expect(await failed.text()).not.toContain('sensitive');
  });
  it('keeps local disconnect available while locked or provider setup is unavailable', async () => {
    m.connections
      .mockResolvedValueOnce([connection])
      .mockResolvedValueOnce([{ ...connection, status: 'revocation_pending' }]);
    m.unlocked.mockResolvedValue(new Response(null, { status: 402 }));
    m.config.mockImplementation(() => {
      throw new GmailError('not_configured');
    });
    const response = await action(request({ action: 'disconnect' }), context);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: { status: 'disconnected_revoke_pending' },
    });
    expect(m.rpc).toHaveBeenCalledWith('source_control_v1', {
      p_connection: connectionId,
      p_action: 'disconnect',
    });
    expect(m.unlocked).not.toHaveBeenCalled();
    expect(m.restock).not.toHaveBeenCalled();
  });
  it('does not claim pending revocation when no credential remained', async () => {
    m.connections
      .mockResolvedValueOnce([connection])
      .mockResolvedValueOnce([{ ...connection, status: 'disconnected' }]);
    const response = await action(request({ action: 'disconnect' }), context);
    expect(await response.json()).toMatchObject({ data: { status: 'disconnected' } });
    expect(m.config).not.toHaveBeenCalled();
  });
  it('rejects forged tenant input and does not fabricate empty connection reads', async () => {
    expect(
      (await action(request({ action: 'pause', organizationId: session.organizationId }), context))
        .status,
    ).toBe(422);
    expect(m.rpc).not.toHaveBeenCalled();
    m.connections.mockRejectedValue(new Error('private DB error'));
    const response = await GET();
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain('private DB');
  });
});
