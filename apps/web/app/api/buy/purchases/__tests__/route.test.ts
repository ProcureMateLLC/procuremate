import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';
const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  createClient: vi.fn(),
  checkRateLimit: vi.fn(),
  requireUnlockedWorkspace: vi.fn(),
  requireRestockAccess: vi.fn(),
  confirmPurchaseInvoice: vi.fn(),
  loadPurchaseReconciliation: vi.fn(),
  assertSameOrigin: vi.fn(),
}));
vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/api/csrf', () => ({ assertSameOrigin: mocks.assertSameOrigin }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/billing/guard', () => ({
  requireUnlockedWorkspace: mocks.requireUnlockedWorkspace,
}));
vi.mock('@/lib/buy/restock-preview-access', () => ({
  requireRestockAccess: mocks.requireRestockAccess,
}));
vi.mock('@/lib/purchasing/purchase-confirmation', () => ({
  confirmPurchaseInvoice: mocks.confirmPurchaseInvoice,
}));
vi.mock('@/lib/purchasing/purchase-confirmation-load', () => ({
  loadPurchaseReconciliation: mocks.loadPurchaseReconciliation,
}));
import * as web from '../route';
import * as mobile from '@/app/api/mobile/buy/purchases/route';

const sb = {};
const id = '00000000-0000-4000-8000-000000000001';
const body = { version: 'purchase-confirmation-v1', invoiceId: id, action: 'hold' };
const request = (method = 'POST', version = String(MOBILE_API_VERSION), payload: unknown = body) =>
  new NextRequest(`https://test/api/buy/purchases?claimId=${id}`, {
    method,
    headers: { 'content-type': 'application/json', 'X-ProcureMate-Mobile-Version': version },
    ...(method === 'POST' ? { body: JSON.stringify(payload) } : {}),
  });
beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSession.mockResolvedValue({ userId: 'user', organizationId: 'org-a', role: 'owner' });
  mocks.createClient.mockResolvedValue(sb);
  for (const gate of [
    mocks.assertSameOrigin,
    mocks.checkRateLimit,
    mocks.requireUnlockedWorkspace,
    mocks.requireRestockAccess,
  ])
    gate.mockReturnValue(null);
  mocks.confirmPurchaseInvoice.mockResolvedValue({
    ok: true,
    data: { version: 1, invoiceId: id, state: 'held' },
  });
  mocks.loadPurchaseReconciliation.mockResolvedValue({
    version: 'purchase-reconciliation-v1',
    paidMinor: '0',
  });
});
describe.each([
  ['web', web],
  ['mobile', mobile],
] as const)('%s purchase-only contract', (_name, route) => {
  it('requires session before version/permission and all IO', async () => {
    mocks.getSession.mockResolvedValue(null);
    expect((await route.POST(request('POST', '0'))).status).toBe(401);
    expect(mocks.createClient).not.toHaveBeenCalled();
  });
  it('denies staff writes and private reconciliation reads', async () => {
    mocks.getSession.mockResolvedValue({ userId: 'staff', organizationId: 'org-a', role: 'staff' });
    expect((await route.POST(request())).status).toBe(403);
    expect((await route.GET(request('GET'))).status).toBe(403);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
  });
  it.each(['checkRateLimit', 'requireUnlockedWorkspace', 'requireRestockAccess'] as const)(
    'returns the %s refusal before service IO',
    async (gate) => {
      const refusal = new Response(null, { status: 403 });
      mocks[gate].mockReturnValue(refusal);
      expect(await route.POST(request())).toBe(refusal);
      expect(mocks.confirmPurchaseInvoice).not.toHaveBeenCalled();
    },
  );
  it('delegates both clients to the same org-scoped financial service', async () => {
    expect((await route.POST(request())).status).toBe(200);
    expect(mocks.confirmPurchaseInvoice).toHaveBeenCalledExactlyOnceWith(sb, 'org-a', body);
    expect((await route.GET(request('GET'))).status).toBe(200);
    expect(mocks.loadPurchaseReconciliation).toHaveBeenCalledExactlyOnceWith(sb, id);
  });
  it('returns a domain conflict without claiming success', async () => {
    mocks.confirmPurchaseInvoice.mockResolvedValue({
      ok: false,
      response: new Response(null, { status: 409 }),
    });
    expect((await route.POST(request())).status).toBe(409);
  });
  it('bounds chunked JSON bodies before service processing', async () => {
    expect(
      (
        await route.POST(
          request('POST', String(MOBILE_API_VERSION), { large: 'x'.repeat(1_000_001) }),
        )
      ).status,
    ).toBe(413);
    expect(mocks.confirmPurchaseInvoice).not.toHaveBeenCalled();
  });
  it('returns 404 for missing purchase and 500 for incomplete evidence, never a zero total', async () => {
    mocks.loadPurchaseReconciliation.mockResolvedValue(null);
    expect((await route.GET(request('GET'))).status).toBe(404);
    mocks.loadPurchaseReconciliation.mockRejectedValue(new Error('private details'));
    const response = await route.GET(request('GET'));
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain('private details');
  });
});
it('mobile requires the installed API version before billing or rates', async () => {
  expect((await mobile.POST(request('POST', '0'))).status).toBe(409);
  expect((await mobile.GET(request('GET', '0'))).status).toBe(409);
  expect(mocks.checkRateLimit).not.toHaveBeenCalled();
});
it('web enforces same-origin before financial IO', async () => {
  const refusal = new Response(null, { status: 403 });
  mocks.assertSameOrigin.mockReturnValue(refusal);
  expect(await web.POST(request())).toBe(refusal);
  expect(mocks.confirmPurchaseInvoice).not.toHaveBeenCalled();
});
