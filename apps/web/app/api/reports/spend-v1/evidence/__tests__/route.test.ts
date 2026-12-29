import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { spendMetricFixture, spendFactFixture, SPEND_ORG } from '@/tests/fixtures/spend-metrics';
const m = vi.hoisted(() => ({
  session: vi.fn(),
  cap: vi.fn(),
  plan: vi.fn(),
  gate: vi.fn(),
  rate: vi.fn(),
  load: vi.fn(),
}));
vi.mock('@/lib/auth/session', () => ({ getSession: m.session }));
vi.mock('@/lib/auth/capabilities', () => ({ hasCapability: m.cap }));
vi.mock('@/lib/billing/plans-load', () => ({ loadBillingPlan: m.plan }));
vi.mock('@/lib/buy/restock-preview-access', () => ({ requireRestockAccess: m.gate }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: m.rate, rateLimiters: { standard: {} } }));
vi.mock('@/lib/supabase/server', () => ({ createClient: () => Promise.resolve({}) }));
vi.mock('@/lib/reports/spend-evidence-load', () => ({ loadSpendEvidence: m.load }));
import { SpendReadError } from '@/lib/reports/spend-metrics-load';
import { GET } from '../route';
const req = () =>
  new NextRequest(
    'http://fixture/api/reports/spend-v1/evidence?' +
      new URLSearchParams({
        factId: spendFactFixture().id,
        scope: JSON.stringify(spendMetricFixture().request),
      }).toString(),
  );
beforeEach(() => {
  vi.clearAllMocks();
  m.session.mockResolvedValue({ userId: 'u', organizationId: SPEND_ORG, role: 'manager' });
  m.cap.mockResolvedValue(true);
  m.plan.mockResolvedValue({ plan: 'pro' });
  m.gate.mockResolvedValue(null);
  m.rate.mockResolvedValue(null);
  m.load.mockResolvedValue({ factId: spendFactFixture().id });
});
describe('private spend evidence route', () => {
  it.each(['auth', 'staff', 'plan', 'capability', 'restock', 'rate'])(
    'blocks %s before evidence reads',
    async (gate) => {
      if (gate === 'auth') m.session.mockResolvedValue(null);
      if (gate === 'staff') m.session.mockResolvedValue({ role: 'staff' });
      if (gate === 'plan') m.plan.mockResolvedValue({ plan: 'starter' });
      if (gate === 'capability') m.cap.mockResolvedValue(false);
      if (gate === 'restock') m.gate.mockResolvedValue(new Response(null, { status: 403 }));
      if (gate === 'rate') m.rate.mockResolvedValue(new Response(null, { status: 429 }));
      const response = await GET(req());
      expect(response.status).toBe(gate === 'auth' ? 401 : gate === 'rate' ? 429 : 403);
      expect(m.load).not.toHaveBeenCalled();
    },
  );
  it('reads with the authenticated tenant and preserves the exact selected page scope', async () => {
    const response = await GET(req());
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(m.load).toHaveBeenCalledWith({}, SPEND_ORG, {
      factId: spendFactFixture().id,
      scope: spendMetricFixture().request,
    });
  });
  it.each([
    ['40001', 409, 'snapshot_changed'],
    ['42501', 403, 'forbidden'],
    ['XX000', 503, 'spend_unavailable'],
  ])('preserves %s error distinctions', async (code, status, responseCode) => {
    m.load.mockRejectedValueOnce(new SpendReadError('Safe failure', String(code)));
    const response = await GET(req());
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ ok: false, error: { code: responseCode } });
  });
});
