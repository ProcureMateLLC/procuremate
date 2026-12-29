import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  retrieve: vi.fn(),
  creditInsert: vi.fn(),
  creditInsertPayloads: [] as Record<string, unknown>[],
  loggerWarn: vi.fn(),
  loggerError: vi.fn(),
  loggerInfo: vi.fn(),
}));

vi.mock('@/lib/stripe/client', () => ({
  getStripe: () => ({ checkout: { sessions: { retrieve: h.retrieve } } }),
}));
vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: () => ({
    from: () => ({
      insert: (payload: Record<string, unknown>) => {
        h.creditInsertPayloads.push(payload);
        return h.creditInsert(payload);
      },
    }),
  }),
}));
vi.mock('@/lib/logger', () => ({
  logger: { warn: h.loggerWarn, error: h.loggerError, info: h.loggerInfo },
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
vi.mock('@/lib/api/csrf', () => ({ assertSameOrigin: vi.fn().mockReturnValue(null) }));
vi.mock('@/lib/rate-limit', () => ({
  rateLimiters: { standard: {} },
  checkRateLimit: vi.fn().mockResolvedValue(null),
}));

import { POST } from '../confirm/route';

const PAID = {
  id: 'cs_test_1',
  payment_status: 'paid',
  metadata: { kind: 'ai_credit', organization_id: 'org-1', amount_micros: '25000000' },
};

function req(sessionId: unknown = 'cs_test_1') {
  return new Request('http://test/api/ai-credit/confirm', {
    method: 'POST',
    body: JSON.stringify({ session_id: sessionId }),
  }) as unknown as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  h.creditInsertPayloads.length = 0;
  h.creditInsert.mockResolvedValue({ error: null });
  h.retrieve.mockResolvedValue(PAID);
});

describe('POST /api/ai-credit/confirm', () => {
  it('grants using values read back from Stripe, not from the browser', async () => {
    // The caller supplies only an opaque session id; org and amount come from
    // the session Stripe returns.
    const res = await POST(req());
    expect(res.status).toBe(200);
    expect(h.creditInsertPayloads).toEqual([
      { organization_id: 'org-1', amount_micros: 25_000_000, stripe_session_id: 'cs_test_1' },
    ]);
  });

  it('REFUSES a session belonging to another organization', async () => {
    // A cross-tenant credit grant is a P0 by the repo's own standard, and it
    // was guarded by an untested `if`.
    h.retrieve.mockResolvedValue({
      ...PAID,
      metadata: { ...PAID.metadata, organization_id: 'other-org' },
    });
    const res = await POST(req());
    expect(res.status).toBe(403);
    expect(h.creditInsertPayloads).toHaveLength(0);
    expect(h.loggerWarn).toHaveBeenCalled();
  });

  it('refuses a session that is not an AI-credit purchase', async () => {
    // Without this, a base-plan subscription session id could be replayed as a
    // credit grant.
    h.retrieve.mockResolvedValue({ ...PAID, metadata: { organization_id: 'org-1' } });
    const res = await POST(req());
    expect(res.status).toBe(422);
    expect(h.creditInsertPayloads).toHaveLength(0);
  });

  it('reports an unpaid session as PENDING, never as granted', async () => {
    // 202 + pending:true. Returning a plain 200 made the client announce
    // "Credit added." and strip the id needed to retry.
    h.retrieve.mockResolvedValue({ ...PAID, payment_status: 'unpaid' });
    const res = await POST(req());
    expect(res.status).toBe(202);
    const body = (await res.json()) as { data: { granted: boolean; pending: boolean } };
    expect(body.data.granted).toBe(false);
    expect(body.data.pending).toBe(true);
    expect(h.creditInsertPayloads).toHaveLength(0);
  });

  it('refuses an amount that is not one of the offered packs', async () => {
    h.retrieve.mockResolvedValue({ ...PAID, metadata: { ...PAID.metadata, amount_micros: '999' } });
    const res = await POST(req());
    expect(res.status).toBe(422);
    expect(h.creditInsertPayloads).toHaveLength(0);
  });

  it('rejects a session id that is not a Stripe session id', async () => {
    const res = await POST(req('../../etc/passwd'));
    expect(res.status).toBe(422);
    expect(h.retrieve).not.toHaveBeenCalled();
  });

  it('reports an already-granted session as success, not an error', async () => {
    // The webhook may have won the race; the customer has their credit.
    h.creditInsert.mockResolvedValue({ error: { code: '23505', message: 'duplicate key' } });
    const res = await POST(req());
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { alreadyGranted: boolean } };
    expect(body.data.alreadyGranted).toBe(true);
  });
});
