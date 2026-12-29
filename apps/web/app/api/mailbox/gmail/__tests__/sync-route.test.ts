import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
const m = vi.hoisted(() => ({
  session: vi.fn(),
  csrf: vi.fn(),
  limited: vi.fn(),
  restock: vi.fn(),
  locked: vi.fn(),
  available: vi.fn(),
  progress: vi.fn(),
  request: vi.fn(),
  poll: vi.fn(),
  due: vi.fn(),
  cron: vi.fn(),
  service: vi.fn(),
}));
vi.mock('@/lib/auth/session', () => ({ getSession: m.session }));
vi.mock('@/lib/supabase/server', () => ({ createClient: () => ({}) }));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: m.service }));
vi.mock('@/lib/api/csrf', () => ({ assertSameOrigin: m.csrf }));
vi.mock('@/lib/api/cron-auth', () => ({ requireCronSecret: m.cron }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: m.limited,
  getClientIp: () => 'test',
  rateLimiters: { standard: {}, webhook: {} },
}));
vi.mock('@/lib/buy/restock-preview-access', () => ({ requireRestockAccess: m.restock }));
vi.mock('@/lib/billing/guard', () => ({ requireUnlockedWorkspace: m.locked }));
vi.mock('@/lib/mailbox/gmail/config', () => ({
  gmailCaptureAvailable: m.available,
  gmailConfig: () => ({}),
}));
vi.mock('@/lib/mailbox/gmail/sync-store', () => ({
  loadGmailSyncProgress: m.progress,
  requestGmailPoll: m.request,
  runGmailSource: m.poll,
  dueGmailSources: m.due,
}));
import { SourceProcessingError } from '@/lib/sources/processing';
import { GET, POST } from '../[id]/sync/route';
import { GET as cron } from '@/app/api/cron/source-sync/route';
const id = '11111111-1111-4111-8111-111111111111',
  context = { params: Promise.resolve({ id }) };
const request = (body: unknown = { action: 'check' }) =>
  new NextRequest('https://app.example.test/api/mailbox/gmail/' + id + '/sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
beforeEach(() => {
  vi.resetAllMocks();
  m.session.mockResolvedValue({ userId: 'owner', role: 'owner' });
  m.available.mockReturnValue(true);
  m.progress.mockResolvedValue({ connectionId: id });
  m.poll.mockResolvedValue({ state: 'in_progress', accepted: 2 });
  m.due.mockResolvedValue([id]);
});
describe('Gmail actual sync route gates', () => {
  it('GET reads progress only, without acquiring credentials or dispatching', async () => {
    expect((await GET(request(), context)).status).toBe(200);
    expect(m.poll).not.toHaveBeenCalled();
    expect(m.service).not.toHaveBeenCalled();
    expect(m.request).not.toHaveBeenCalled();
  });
  it('checks actual tenant/capability before the privileged worker', async () => {
    m.progress.mockRejectedValue(new SourceProcessingError('forbidden'));
    expect((await POST(request(), context)).status).toBe(403);
    expect(m.service).not.toHaveBeenCalled();
    expect(m.poll).not.toHaveBeenCalled();
  });
  it('refuses CSRF, staff, disabled capture and arbitrary worker payloads', async () => {
    m.csrf.mockReturnValueOnce(new Response(null, { status: 403 }));
    expect((await POST(request(), context)).status).toBe(403);
    m.session.mockResolvedValueOnce({ role: 'staff' });
    expect((await POST(request(), context)).status).toBe(403);
    m.available.mockReturnValueOnce(false);
    expect((await POST(request(), context)).status).toBe(503);
    expect(
      (await POST(request({ action: 'check', organizationId: 'other' }), context)).status,
    ).toBe(422);
    expect(m.poll).not.toHaveBeenCalled();
  });
  it('uses current SQL authorization and reports fresh durable progress', async () => {
    expect((await POST(request(), context)).status).toBe(200);
    expect(m.request).toHaveBeenCalledWith({}, id);
    expect(m.progress).toHaveBeenCalledTimes(2);
    expect(m.poll).toHaveBeenCalledTimes(1);
  });
  it('cron requires its secret and activation; failures remain failures', async () => {
    m.cron.mockReturnValueOnce(new Response(null, { status: 401 }));
    expect((await cron(request())).status).toBe(401);
    expect(m.due).not.toHaveBeenCalled();
    m.available.mockReturnValueOnce(false);
    expect(await (await cron(request())).json()).toMatchObject({
      ok: true,
      data: { state: 'inactive', processed: 0 },
    });
    expect(m.due).not.toHaveBeenCalled();
    m.poll.mockRejectedValue(new Error('unavailable'));
    expect((await cron(request())).status).toBe(503);
  });
});
