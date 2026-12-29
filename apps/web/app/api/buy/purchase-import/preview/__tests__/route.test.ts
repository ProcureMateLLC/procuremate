import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  hasCapability: vi.fn(),
  createClient: vi.fn(),
  checkRateLimit: vi.fn(),
  requireUnlockedWorkspace: vi.fn(),
  requireRestockAccess: vi.fn(),
  assertSameOrigin: vi.fn(),
}));
vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/auth/capabilities', () => ({ hasCapability: mocks.hasCapability }));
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
import { POST } from '../route';
const input = {
  format: 'csv',
  content:
    'id,kind,date,supplier,currency,exponent,amount\na,purchase,2025-02-28,Repair shop,USD,2,1234',
  mapping: {
    id: 'id',
    kind: 'kind',
    date: 'date',
    supplier: 'supplier',
    currency: 'currency',
    exponent: 'exponent',
    amountMinor: 'amount',
    reference: null,
    description: null,
    category: null,
    relatedRecordId: null,
  },
};
const request = (body: unknown = input) =>
  new NextRequest('https://test/api/buy/purchase-import/preview', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
beforeEach(() => {
  vi.resetAllMocks();
  mocks.getSession.mockResolvedValue({ userId: 'owner', organizationId: 'org', role: 'owner' });
  mocks.createClient.mockResolvedValue({});
  mocks.hasCapability.mockResolvedValue(true);
  for (const gate of [
    mocks.checkRateLimit,
    mocks.requireUnlockedWorkspace,
    mocks.requireRestockAccess,
    mocks.assertSameOrigin,
  ])
    gate.mockReturnValue(null);
});
describe('purchase import preview API', () => {
  it('uses the real parser and returns a dry run without a financial writer', async () => {
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      data: { ready: true, coverage: { mode: 'manual_file' }, totals: [{ purchases: '1234' }] },
    });
  });
  it('rejects unknown/staff/capability-denied callers', async () => {
    mocks.getSession.mockResolvedValue(null);
    expect((await POST(request())).status).toBe(401);
    mocks.getSession.mockResolvedValue({ role: 'staff' });
    expect((await POST(request())).status).toBe(403);
    expect(mocks.createClient).not.toHaveBeenCalled();
    mocks.getSession.mockResolvedValue({ role: 'owner', userId: 'owner' });
    mocks.hasCapability.mockResolvedValue(false);
    expect((await POST(request())).status).toBe(403);
  });
  it.each([
    'checkRateLimit',
    'requireUnlockedWorkspace',
    'requireRestockAccess',
    'assertSameOrigin',
  ] as const)('honors %s before parsing', async (gate) => {
    const refusal = new Response(null, { status: 403 });
    mocks[gate].mockReturnValue(refusal);
    expect(await POST(request())).toBe(refusal);
    expect(mocks.createClient).not.toHaveBeenCalled();
  });
  it('bounds input and reports malformed mapping as 422', async () => {
    expect((await POST(request({ ...input, content: 'x'.repeat(1_048_577) }))).status).toBe(413);
    expect((await POST(request({ ...input, mapping: {} }))).status).toBe(422);
  });
});
