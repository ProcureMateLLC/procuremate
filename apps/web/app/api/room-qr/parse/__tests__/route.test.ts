import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

/**
 * Gate coverage. This route had no suite, so deleting its assertAiCredit call
 * shipped green. Asserting the model was NOT called is the load-bearing half:
 * it fails if the gate is ever moved below the paid call.
 */
const gateMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/ai-credit/gate', () => ({ assertAiCredit: gateMock, hasAiCredit: vi.fn() }));

const createMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/claude/client', () => ({
  getAnthropic: () => ({ messages: { create: createMock } }),
  PRIMARY_MODEL: 'claude-sonnet-4-6',
}));
vi.mock('@/lib/api/csrf', () => ({ assertSameOrigin: vi.fn().mockReturnValue(null) }));
vi.mock('@/lib/room-qr/guest-auth', () => ({
  readGuestGrant: vi
    .fn()
    .mockReturnValue({ orgId: 'guest-org', roomId: 'r-1', vertical: 'medical_clinic' }),
}));
vi.mock('@/lib/rate-limit', () => ({
  rateLimiters: { ai: {} },
  checkRateLimit: vi.fn().mockResolvedValue(null),
}));
vi.mock('@/lib/ai-credit/record', () => ({ recordAiUsage: vi.fn() }));

import { POST } from '../route';

const blocked = () =>
  new Response(JSON.stringify({ ok: false, error: { code: 'ai_credit_exhausted' } }), {
    status: 402,
    headers: { 'content-type': 'application/json' },
  });

beforeEach(() => {
  vi.clearAllMocks();
  gateMock.mockResolvedValue(null);
});

describe('POST /api/room-qr/parse — AI credit gate', () => {
  it('refuses with 402 and never calls the model when credit is exhausted', async () => {
    gateMock.mockResolvedValueOnce(blocked());
    const req = new Request('https://x/api/room-qr/parse', {
      method: 'POST',
      body: JSON.stringify({ message: 'two boxes of gloves' }),
    }) as unknown as NextRequest;

    const res = await POST(req);

    expect(res.status).toBe(402);
    expect(createMock).not.toHaveBeenCalled();
  });

  it('bills the GRANT org, never a session org', async () => {
    // A copy-paste to session.organizationId here would gate and bill the wrong
    // tenant — guest routes have no session at all.
    const req = new Request('https://x/api/room-qr/parse', {
      method: 'POST',
      body: JSON.stringify({ message: 'x' }),
    }) as unknown as NextRequest;

    await POST(req);

    expect(gateMock).toHaveBeenCalledWith('guest-org');
  });
});
