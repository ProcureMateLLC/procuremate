import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

/**
 * Gate coverage. This route ran a full research sweep — dozens of billable
 * Claude + Tavily calls from one click — with no AI-credit check at all, and
 * had no suite to notice. Asserting the sweep was NOT reached is the
 * load-bearing half: it fails if the gate is ever moved below the paid work.
 */
const gateMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/ai-credit/gate', () => ({ assertAiCredit: gateMock, hasAiCredit: vi.fn() }));

const runUrgencySweep = vi.hoisted(() => vi.fn());
const runResearchSweep = vi.hoisted(() => vi.fn());
vi.mock('@/lib/buy-agent/engine', () => ({ runUrgencySweep, runResearchSweep }));
const runVerdictSweep = vi.hoisted(() => vi.fn());
vi.mock('@/lib/buy-agent/verdict-sweep', () => ({ runVerdictSweep }));
vi.mock('@/lib/buy-agent/research-config', () => ({ missingResearchEnv: () => null }));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: () => ({}) }));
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

// Restock preview gate: pass-through here so these suites keep testing the
// route. The guard's own behavior is covered in
// lib/buy/__tests__/restock-preview-access.test.ts, and that every gated route
// still calls it is covered in app/api/__tests__/restock-gate-wiring.test.ts.
vi.mock('@/lib/buy/restock-preview-access', () => ({
  requireRestockAccess: () => Promise.resolve(null),
}));
vi.mock('@/lib/billing/guard', () => ({
  requireUnlockedWorkspace: vi.fn().mockResolvedValue(null),
}));
vi.mock('@/lib/rate-limit', () => ({
  rateLimiters: { ai: {} },
  checkRateLimit: vi.fn().mockResolvedValue(null),
}));

import { POST } from '../route';

const blocked = () =>
  new Response(JSON.stringify({ ok: false, error: { code: 'ai_credit_exhausted' } }), {
    status: 402,
    headers: { 'content-type': 'application/json' },
  });

const req = () =>
  new Request('http://test/api/buy/research', {
    method: 'POST',
    body: JSON.stringify({}),
  }) as unknown as NextRequest;

beforeEach(() => {
  vi.clearAllMocks();
  gateMock.mockResolvedValue(null);
  runUrgencySweep.mockResolvedValue({ updated: 0, thresholdProposals: 0, byItem: new Map() });
  runResearchSweep.mockResolvedValue({ researched: 0, created: 0, skipped: [] });
  runVerdictSweep.mockResolvedValue({ written: 0 });
});

describe('POST /api/buy/research — AI credit gate', () => {
  it('returns 402 and researches nothing when credit is exhausted', async () => {
    gateMock.mockResolvedValue(blocked());
    const res = await POST(req());
    expect(res.status).toBe(402);
    expect(runResearchSweep).not.toHaveBeenCalled();
    // The urgency sweep is free (no AI), but it still must not run: returning a
    // 402 after mutating urgency would half-apply the request.
    expect(runUrgencySweep).not.toHaveBeenCalled();
    expect(runVerdictSweep).not.toHaveBeenCalled();
  });

  it('runs the sweep when credit remains', async () => {
    const res = await POST(req());
    expect(res.status).toBe(200);
    expect(runResearchSweep).toHaveBeenCalled();
  });
});
