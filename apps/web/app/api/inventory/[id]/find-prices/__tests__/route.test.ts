// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';
import { UPSTREAM_QUOTA_MESSAGE, UpstreamQuotaError } from '@/lib/api/upstream-quota';
import { ResearchRateLimitedError } from '@/lib/buy-agent/pipeline';

const {
  classifyVendorsMock,
  createClientMock,
  createServiceRoleClientMock,
  fromMock,
  getSessionMock,
  requireUnlockedWorkspaceMock,
  researchOfferWithClaudeMock,
  selectEligibleItemsMock,
} = vi.hoisted(() => ({
  classifyVendorsMock: vi.fn(),
  createClientMock: vi.fn(),
  createServiceRoleClientMock: vi.fn(),
  fromMock: vi.fn(),
  getSessionMock: vi.fn(),
  requireUnlockedWorkspaceMock: vi.fn(),
  researchOfferWithClaudeMock: vi.fn(),
  selectEligibleItemsMock: vi.fn(),
}));

vi.mock('@/lib/ai-credit/gate', () => ({
  // These suites exercise route behavior, not billing. The gate has its own
  // tests (lib/ai-credit); here it always allows so a mocked Supabase client
  // without .rpc doesn't fail every case for the wrong reason.
  assertAiCredit: vi.fn().mockResolvedValue(null),
  hasAiCredit: vi.fn().mockResolvedValue(true),
}));

vi.mock('@/lib/auth/session', () => ({ getSession: getSessionMock }));

// Restock preview gate: pass-through here so these suites keep testing the
// route. The guard's own behavior is covered in
// lib/buy/__tests__/restock-preview-access.test.ts, and that every gated route
// still calls it is covered in app/api/__tests__/restock-gate-wiring.test.ts.
vi.mock('@/lib/buy/restock-preview-access', () => ({
  requireRestockAccess: () => Promise.resolve(null),
}));
vi.mock('@/lib/billing/guard', () => ({
  requireUnlockedWorkspace: requireUnlockedWorkspaceMock,
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  rateLimiters: { ai: {} },
}));
vi.mock('@/lib/buy-agent/research-config', () => ({ missingResearchEnv: () => null }));
vi.mock('@/lib/supabase/server', () => ({ createClient: createClientMock }));
vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: createServiceRoleClientMock,
}));
vi.mock('@/lib/buy-agent/engine', () => ({ selectEligibleItems: selectEligibleItemsMock }));
vi.mock('@/lib/buy-agent/research', () => ({
  researchOfferWithClaude: researchOfferWithClaudeMock,
}));
vi.mock('@/lib/claude/client', () => ({ FAST_MODEL: 'fast-model' }));
vi.mock('@/lib/vendor-universe/classify', () => ({ classifyVendors: classifyVendorsMock }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn() }));
vi.mock('@/lib/logger', () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

import { POST } from '../route';

const ITEM_ID = '11111111-1111-4111-8111-111111111111';
const context = { params: Promise.resolve({ id: ITEM_ID }) };
const request = new Request('http://test/api/inventory/item/find-prices', {
  method: 'POST',
}) as unknown as NextRequest;

beforeEach(() => {
  vi.clearAllMocks();
  getSessionMock.mockResolvedValue({
    userId: 'user-1',
    organizationId: 'org-1',
    role: 'owner',
    vertical: 'homeless_shelter',
  });
  requireUnlockedWorkspaceMock.mockResolvedValue(null);

  const ownershipQuery: Record<string, unknown> = {};
  ownershipQuery.select = vi.fn(() => ownershipQuery);
  ownershipQuery.eq = vi.fn(() => ownershipQuery);
  ownershipQuery.maybeSingle = vi.fn().mockResolvedValue({ data: { id: ITEM_ID }, error: null });
  fromMock.mockReturnValue(ownershipQuery);
  createClientMock.mockResolvedValue({ from: fromMock });
  createServiceRoleClientMock.mockReturnValue({});
  selectEligibleItemsMock.mockResolvedValue([{ id: ITEM_ID, item_name: 'Gloves' }]);
  researchOfferWithClaudeMock.mockRejectedValue(new UpstreamQuotaError());
});

describe('POST /api/inventory/[id]/find-prices', () => {
  it('returns a typed 503 without persisting vendors or prices when quota is exhausted', async () => {
    const response = await POST(request, context);

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: { message: UPSTREAM_QUOTA_MESSAGE, code: 'upstream_quota' },
    });
    expect(researchOfferWithClaudeMock).toHaveBeenCalledOnce();
    expect(fromMock).toHaveBeenCalledWith('inventory_items');
    expect(fromMock).not.toHaveBeenCalledWith('vendors');
    expect(fromMock).not.toHaveBeenCalledWith('vendor_prices');
    expect(classifyVendorsMock).not.toHaveBeenCalled();
  });
});

describe('a rate-limited store search', () => {
  it('says the search is busy with a 429 and persists nothing', async () => {
    researchOfferWithClaudeMock.mockRejectedValue(new ResearchRateLimitedError());

    const response = await POST(request, context);

    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: {
        message: 'Store search is busy right now. Try again in a minute.',
        code: 'rate_limited',
      },
    });
    expect(fromMock).not.toHaveBeenCalledWith('vendors');
    expect(fromMock).not.toHaveBeenCalledWith('vendor_prices');
  });
});

describe('AI credit gate', () => {
  it('refuses with 402 and never researches when credit is exhausted', async () => {
    // Mutation-proven gap: deleting assertAiCredit from this route shipped
    // green. The "never called" half catches a gate moved below the paid call.
    const { assertAiCredit } = await import('@/lib/ai-credit/gate');
    vi.mocked(assertAiCredit).mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: false, error: { code: 'ai_credit_exhausted' } }), {
        status: 402,
        headers: { 'content-type': 'application/json' },
      }),
    );
    researchOfferWithClaudeMock.mockClear();

    const request = new Request('http://test/api/inventory/i-1/find-prices', { method: 'POST' });
    const context = { params: Promise.resolve({ id: 'i-1' }) };
    const response = await POST(request as never, context);

    expect(response.status).toBe(402);
    expect(researchOfferWithClaudeMock).not.toHaveBeenCalled();
  });
});
