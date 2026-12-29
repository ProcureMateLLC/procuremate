import { describe, it, expect, vi, beforeEach } from 'vitest';
import { type NextRequest } from 'next/server';

const rpcMock = vi.hoisted(() => vi.fn());
const sessionMock = vi.hoisted(() => vi.fn());
const commandMocks = vi.hoisted(() => ({
  acceptRecommendation: vi.fn(),
  dismissRecommendation: vi.fn(),
}));
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve({ rpc: rpcMock, from: vi.fn() }),
}));
vi.mock('@/lib/auth/session', () => ({
  getSession: sessionMock,
}));

// Restock preview gate: pass-through here so these suites keep testing the
// route. The guard's own behavior is covered in
// lib/buy/__tests__/restock-preview-access.test.ts, and that every gated route
// still calls it is covered in app/api/__tests__/restock-gate-wiring.test.ts.
vi.mock('@/lib/buy/restock-preview-access', () => ({
  requireRestockAccess: () => Promise.resolve(null),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  getClientIp: () => 'test-ip',
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/recommendations/commands', async () => ({
  ...(await vi.importActual('@/lib/recommendations/commands')),
  ...commandMocks,
}));

import { POST as acceptPOST } from '../[id]/accept/route';
import { POST as dismissPOST } from '../[id]/dismiss/route';

beforeEach(() => {
  rpcMock.mockReset();
  sessionMock.mockReset();
  sessionMock.mockResolvedValue({ userId: 'u-1', organizationId: 'o-1', role: 'manager' });
  commandMocks.acceptRecommendation.mockReset();
  commandMocks.dismissRecommendation.mockReset();
  commandMocks.acceptRecommendation.mockResolvedValue({ accepted: true });
  commandMocks.dismissRecommendation.mockResolvedValue({ dismissed: true });
});

const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const recId = '11111111-1111-4111-8111-111111111111';

describe('accept', () => {
  it('denies staff even when an undeployed capability table still grants the action', async () => {
    sessionMock.mockResolvedValueOnce({ userId: 'staff-1', organizationId: 'o-1', role: 'staff' });
    const req = new Request(`http://test/api/recommendations/${recId}/accept`, {
      method: 'POST',
      headers: { host: 'test' },
      body: JSON.stringify({}),
    });

    expect((await acceptPOST(req as NextRequest, ctx(recId))).status).toBe(403);
    expect(commandMocks.acceptRecommendation).not.toHaveBeenCalled();
  });

  it('calls accept_recommendation RPC', async () => {
    rpcMock.mockResolvedValueOnce({ data: null, error: null });
    const req = new Request(`http://test/api/recommendations/${recId}/accept`, {
      method: 'POST',
      headers: { host: 'test' },
      body: JSON.stringify({ note: 'taking this one' }),
    });
    const res = await acceptPOST(req as unknown as NextRequest, ctx(recId));
    expect(commandMocks.acceptRecommendation).toHaveBeenCalledWith(expect.anything(), {
      recommendationId: recId,
      organizationId: 'o-1',
      note: 'taking this one',
    });
    expect(rpcMock).not.toHaveBeenCalled();
    expect(res.status).toBe(200);
  });

  it('rejects cross-origin cookie writes before command execution', async () => {
    const req = new Request(`http://test/api/recommendations/${recId}/accept`, {
      method: 'POST',
      headers: { host: 'test', origin: 'https://attacker.example' },
      body: JSON.stringify({}),
    });
    const res = await acceptPOST(req as NextRequest, ctx(recId));
    expect(res.status).toBe(403);
    expect(commandMocks.acceptRecommendation).not.toHaveBeenCalled();
  });
});

describe('dismiss', () => {
  it('calls dismiss_recommendation RPC', async () => {
    rpcMock.mockResolvedValueOnce({ data: null, error: null });
    const req = new Request(`http://test/api/recommendations/${recId}/dismiss`, {
      method: 'POST',
      headers: { host: 'test' },
      body: JSON.stringify({}),
    });
    const res = await dismissPOST(req as unknown as NextRequest, ctx(recId));
    expect(commandMocks.dismissRecommendation).toHaveBeenCalledWith(expect.anything(), {
      recommendationId: recId,
      organizationId: 'o-1',
      note: undefined,
    });
    expect(rpcMock).not.toHaveBeenCalled();
    expect(res.status).toBe(200);
  });
});
