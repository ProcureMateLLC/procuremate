import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

/**
 * Gate coverage. This route had no suite, so deleting its assertAiCredit call
 * shipped green. Asserting the model was NOT called is the load-bearing half:
 * it fails if the gate is ever moved below the paid call.
 */
const gateMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/ai-credit/gate', () => ({ assertAiCredit: gateMock, hasAiCredit: vi.fn() }));

const extractMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/claude/invoice-extraction', () => ({ extractReceivingDraftFromText: extractMock }));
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

import { POST } from '../route';
import { InvoiceReviewRequired } from '@/lib/invoices/invoice-document';

const blocked = () =>
  new Response(JSON.stringify({ ok: false, error: { code: 'ai_credit_exhausted' } }), {
    status: 402,
    headers: { 'content-type': 'application/json' },
  });

beforeEach(() => {
  vi.clearAllMocks();
  gateMock.mockResolvedValue(null);
});

describe('POST /api/receiving/parse-lines — AI credit gate', () => {
  it('returns a useful review-required error for units the existing receiving contract cannot represent', async () => {
    extractMock.mockRejectedValueOnce(new InvoiceReviewRequired());
    const req = new Request('http://test/api/receiving/parse-lines', {
      method: 'POST',
      body: JSON.stringify({ text: 'unknown cases' }),
    }) as NextRequest;
    const res = await POST(req);
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({
      ok: false,
      error: { code: 'invoice_review_required' },
    });
  });
  it('refuses with 402 and never extracts when credit is exhausted', async () => {
    gateMock.mockResolvedValueOnce(blocked());
    const req = new Request('http://test/api/receiving/parse-lines', {
      method: 'POST',
      body: JSON.stringify({ text: '2x gloves 10.00' }),
    }) as unknown as NextRequest;

    const res = await POST(req);

    expect(res.status).toBe(402);
    expect(extractMock).not.toHaveBeenCalled();
  });
});
