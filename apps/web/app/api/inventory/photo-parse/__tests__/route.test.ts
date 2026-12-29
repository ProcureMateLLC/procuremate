import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

/**
 * Gate coverage. This route had no suite, so deleting its assertAiCredit call
 * shipped green. Asserting the model was NOT called is the load-bearing half:
 * it fails if the gate is ever moved below the paid call.
 */
const gateMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/ai-credit/gate', () => ({ assertAiCredit: gateMock, hasAiCredit: vi.fn() }));

const blocked = () =>
  new Response(JSON.stringify({ ok: false, error: { code: 'ai_credit_exhausted' } }), {
    status: 402,
    headers: { 'content-type': 'application/json' },
  });

const createMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/claude/client', () => ({
  getAnthropic: () => ({ messages: { create: createMock } }),
  VISION_MODEL: 'claude-sonnet-4-6',
}));
vi.mock('@/lib/auth/session', () => ({
  getSession: vi.fn().mockResolvedValue({
    userId: 'u-1',
    organizationId: 'org-1',
    organizationName: 'Acme',
    vertical: 'medical_clinic',
    role: 'owner',
    email: 't@t',
  }),
}));
vi.mock('@/lib/billing/guard', () => ({
  requireUnlockedWorkspace: vi.fn().mockResolvedValue(null),
}));
vi.mock('@/lib/rate-limit', () => ({
  rateLimiters: { ai: {} },
  checkRateLimit: vi.fn().mockResolvedValue(null),
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn().mockResolvedValue({}) }));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: vi.fn(() => ({})) }));
vi.mock('@/lib/ai-credit/record', () => ({ recordAiUsage: vi.fn() }));
vi.mock('@/lib/storage/archive-scan', () => ({ archiveScanImage: vi.fn() }));
vi.mock('@/lib/uploads/server', () => ({ resolveUpload: vi.fn() }));

import { POST } from '../route';

beforeEach(() => {
  vi.clearAllMocks();
  gateMock.mockResolvedValue(null);
});

describe('POST /api/inventory/photo-parse — AI credit gate', () => {
  it('refuses with 402 and never calls vision when credit is exhausted', async () => {
    gateMock.mockResolvedValueOnce(blocked());
    const req = new Request('http://test/api/inventory/photo-parse', {
      method: 'POST',
      body: JSON.stringify({}),
    }) as unknown as NextRequest;

    const res = await POST(req);

    expect(res.status).toBe(402);
    expect(createMock).not.toHaveBeenCalled();
  });

  it("gates on the caller's own organization", async () => {
    gateMock.mockResolvedValueOnce(blocked());
    const req = new Request('http://test/api/inventory/photo-parse', {
      method: 'POST',
      body: JSON.stringify({}),
    }) as unknown as NextRequest;

    await POST(req);

    expect(gateMock).toHaveBeenCalledWith('org-1');
  });
});
