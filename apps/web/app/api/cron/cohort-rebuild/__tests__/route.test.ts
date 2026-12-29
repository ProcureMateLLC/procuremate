import { beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
const m = vi.hoisted(() => ({ auth: vi.fn(), limit: vi.fn(), rebuild: vi.fn(), source: {} }));
vi.mock('@/lib/api/cron-auth', () => ({ requireCronSecret: m.auth }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: m.limit,
  getClientIp: () => 'fixture',
  rateLimiters: { webhook: {} },
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: () => ({}) }));
vi.mock('@/lib/buy/cohort-source', () => ({ createCohortSource: () => m.source }));
vi.mock('@/lib/buy/cohort-build', () => ({ rebuildCohort: m.rebuild }));
import { POST } from '../route';
const request = () =>
  new NextRequest('http://localhost/api/cron/cohort-rebuild?quarter=2000-Q1', { method: 'POST' });
beforeEach(() => {
  vi.resetAllMocks();
  m.rebuild.mockResolvedValue({ releaseIds: [], epoch: '1' });
});
it('requires existing cron authorization and never enables serving', async () => {
  m.auth.mockReturnValue(new Response(null, { status: 401 }));
  expect((await POST(request())).status).toBe(401);
  expect(m.rebuild).not.toHaveBeenCalled();
  m.auth.mockReturnValue(null);
  expect(await (await POST(request())).json()).toEqual({
    ok: true,
    data: { state: 'insufficient_evidence' },
  });
  expect(m.rebuild.mock.calls[0]?.[1]).toBe(m.source);
  expect(m.rebuild.mock.calls[0]?.[2]).not.toBe('2000-Q1');
  m.rebuild.mockResolvedValue({ releaseIds: ['fixture'], epoch: '1' });
  expect(await (await POST(request())).json()).toEqual({
    ok: true,
    data: { state: 'built_not_activated' },
  });
});
it('reports failed or revoked rebuilds truthfully', async () => {
  m.rebuild.mockRejectedValue(Error('source withdrawn'));
  expect((await POST(request())).status).toBe(503);
});
