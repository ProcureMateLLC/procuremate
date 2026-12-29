import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { spendMetricFixture, spendFactFixture, SPEND_ORG } from '@/tests/fixtures/spend-metrics';
import { spendMetricsSchema, type SpendRequest } from '@/lib/reports/spend-metrics';
const mocks = vi.hoisted(() => ({ session: vi.fn(), plan: vi.fn(), rate: vi.fn(), rpc: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({ getSession: mocks.session }));
vi.mock('@/lib/billing/plans-load', () => ({ loadBillingPlan: mocks.plan }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: mocks.rate, rateLimiters: { standard: {} } }));
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve({ rpc: mocks.rpc }),
}));
import { GET } from '../route';
const request = (format = 'json', scope: unknown = spendMetricFixture().request) =>
  new NextRequest(
    'http://fixture/api/reports/spend-v1?' +
      new URLSearchParams({ request: JSON.stringify(scope), format }).toString(),
  );
beforeEach(() => {
  vi.clearAllMocks();
  mocks.session.mockResolvedValue({ userId: 'user', organizationId: SPEND_ORG, role: 'staff' });
  mocks.plan.mockResolvedValue({ plan: 'pro' });
  mocks.rate.mockResolvedValue(null);
  mocks.rpc.mockImplementation((_name: string, args: { p_request: SpendRequest }) =>
    Promise.resolve({
      data: spendMetricFixture(args.p_request, [spendFactFixture()]),
      error: null,
    }),
  );
});
describe('scoped spend API', () => {
  it('keeps existing Pro report reads available to staff and scopes to the session tenant', async () => {
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    const body = (await response.json()) as { data: unknown };
    expect(
      spendMetricsSchema.parse(body.data).buckets.find((b) => b.dimension === 'total')?.amountMinor,
    ).toBe('40000');
    expect(mocks.rpc).toHaveBeenCalledWith(
      'load_spend_metrics_v1',
      expect.objectContaining({ p_org: SPEND_ORG }),
    );
  });
  it('exports the complete same-scope contribution without turning it into a JSON envelope', async () => {
    const response = await GET(request('csv'));
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toContain('text/csv');
    expect(response.headers.get('X-Spend-Fact-Count')).toBe('1');
    expect(await response.text()).toContain('"40000","known"');
  });
  it.each([
    [null, 'pro', 401],
    [{ userId: 'user', organizationId: SPEND_ORG }, 'starter', 403],
  ])(
    'rejects unauthenticated or non-Pro requests before the money read',
    async (session, plan, status) => {
      mocks.session.mockResolvedValue(session);
      mocks.plan.mockResolvedValue({ plan });
      expect((await GET(request())).status).toBe(status);
      expect(mocks.rpc).not.toHaveBeenCalled();
    },
  );
  it('honors rate limits before billing and SQL', async () => {
    mocks.rate.mockResolvedValue(new Response(null, { status: 429 }));
    expect((await GET(request())).status).toBe(429);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it('treats malformed scope JSON as invalid input before reading money', async () => {
    const response = await GET(new NextRequest('http://fixture/api/reports/spend-v1?request=%7B'));
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ ok: false, error: { code: 'invalid' } });
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it('rejects forged scope fields and preserves database permission/staleness failures', async () => {
    expect(
      (await GET(request('json', { ...spendMetricFixture().request, organizationId: 'foreign' })))
        .status,
    ).toBe(422);
    expect(mocks.rpc).not.toHaveBeenCalled();
    for (const [code, status, responseCode] of [
      ['42501', 403, 'forbidden'],
      ['40001', 409, 'snapshot_changed'],
      ['PT409', 409, 'snapshot_changed'],
      ['22023', 422, 'invalid'],
      ['XX000', 503, 'spend_unavailable'],
    ] as const) {
      mocks.rpc.mockResolvedValueOnce({ data: null, error: { code } });
      const response = await GET(request());
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ ok: false, error: { code: responseCode } });
    }
  });
});
