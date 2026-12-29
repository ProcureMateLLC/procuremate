import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
const m = vi.hoisted(() => ({
  session: vi.fn(),
  cap: vi.fn(),
  client: vi.fn(),
  service: vi.fn(),
  csrf: vi.fn(),
  limit: vi.fn(),
  unlocked: vi.fn(),
  restock: vi.fn(),
  retain: vi.fn(),
  confirm: vi.fn(),
  read: vi.fn(),
  targets: vi.fn(),
  prepare: vi.fn(),
}));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/auth/session', () => ({ getSession: m.session }));
vi.mock('@/lib/auth/capabilities', () => ({ hasCapability: m.cap }));
vi.mock('@/lib/supabase/server', () => ({ createClient: m.client }));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: m.service }));
vi.mock('@/lib/api/csrf', () => ({ assertSameOrigin: m.csrf }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: m.limit, rateLimiters: { standard: {} } }));
vi.mock('@/lib/billing/guard', () => ({ requireUnlockedWorkspace: m.unlocked }));
vi.mock('@/lib/buy/restock-preview-access', () => ({ requireRestockAccess: m.restock }));
vi.mock('@/lib/sources/purchase-files', () => ({
  retainPurchaseFile: m.retain,
  confirmRetainedPurchaseFile: m.confirm,
  readPurchaseFile: m.read,
  purchaseFileTargets: m.targets,
  prepareRetainedPurchaseFile: m.prepare,
}));
import { POST } from '../route';
import { POST as confirm, GET } from '../[id]/route';
const id = '00000000-0000-4000-8000-000000000001';
const context = { params: Promise.resolve({ id }) };
const request = (body: unknown = {}) =>
  new NextRequest(`https://test/api/buy/purchase-import/${id}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
beforeEach(() => {
  vi.resetAllMocks();
  m.session.mockResolvedValue({ userId: id, organizationId: id, role: 'owner' });
  m.cap.mockResolvedValue(true);
  m.client.mockResolvedValue({});
  m.service.mockReturnValue({});
  m.csrf.mockReturnValue(null);
  for (const fn of [m.limit, m.unlocked, m.restock]) fn.mockResolvedValue(null);
  m.retain.mockResolvedValue({ fileId: id });
  m.confirm.mockResolvedValue({ state: 'complete' });
  m.read.mockResolvedValue({ fileId: id });
});
describe('retained purchase routes (service doubles; SQL and browser cover persistence)', () => {
  it.each(['unknown', 'staff', 'capability'])(
    'denies %s before service use or financial confirmation',
    async (mode) => {
      if (mode === 'unknown') m.session.mockResolvedValue(null);
      if (mode === 'staff') m.session.mockResolvedValue({ userId: id, role: 'staff' });
      if (mode === 'capability') m.cap.mockResolvedValue(false);
      const expected = mode === 'unknown' ? 401 : 403;
      expect((await POST(request())).status).toBe(expected);
      expect((await confirm(request(), context)).status).toBe(expected);
      expect(m.service).not.toHaveBeenCalled();
      expect(m.confirm).not.toHaveBeenCalled();
    },
  );
  it.each(['csrf', 'limit', 'unlocked', 'restock'] as const)(
    'honors %s before source retention',
    async (gate) => {
      m[gate].mockReturnValue(new Response(null, { status: 403 }));
      expect((await POST(request())).status).toBe(403);
      expect((await confirm(request(), context)).status).toBe(403);
      expect(m.retain).not.toHaveBeenCalled();
      expect(m.confirm).not.toHaveBeenCalled();
    },
  );
  it('uses a privileged client only for source staging, never final confirmation', async () => {
    expect((await POST(request())).status).toBe(200);
    expect(m.service).toHaveBeenCalledOnce();
    m.service.mockClear();
    expect((await confirm(request({ reviewed: true }), context)).status).toBe(200);
    expect(m.service).not.toHaveBeenCalled();
    expect(m.confirm).toHaveBeenCalledWith({}, expect.objectContaining({ userId: id }), id, {
      reviewed: true,
    });
  });
  it('rejects oversized retained uploads before invoking source processing', async () => {
    expect((await POST(request({ content: 'x'.repeat(1048577) }))).status).toBe(413);
    expect(m.retain).not.toHaveBeenCalled();
  });
  it('recovers a retained parse only through the explicitly authorized preparation action', async () => {
    m.prepare.mockResolvedValue({ fileId: id, state: 'review' });
    expect((await confirm(request({ action: 'prepare' }), context)).status).toBe(200);
    expect(m.prepare).toHaveBeenCalledWith({}, {}, expect.objectContaining({ userId: id }), id);
    expect(m.confirm).not.toHaveBeenCalled();
  });
  it('does not permit staff to read a saved original', async () => {
    m.session.mockResolvedValue({ role: 'staff' });
    expect((await GET(request(), context)).status).toBe(403);
    expect(m.read).not.toHaveBeenCalled();
  });
});
