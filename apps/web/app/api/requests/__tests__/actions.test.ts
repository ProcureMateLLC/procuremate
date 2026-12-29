import { describe, it, expect, vi, beforeEach } from 'vitest';

const rpc = vi.fn();
const { getSession } = vi.hoisted(() => ({ getSession: vi.fn() }));
const { audit } = vi.hoisted(() => ({ audit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/lib/auth/session', () => ({ getSession }));
// createClient returns rpc plus a minimal builder for the decider-name read
// (from('users').select().eq().maybeSingle()) the approve/deny routes do before
// notifying the asker.
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => ({
    rpc,
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: () => Promise.resolve({ data: { name: 'Boss', email: 'b@x' } }),
        }),
      }),
    }),
  }),
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: () => ({}) }));
// The answered notification is best-effort and fires after the decision; stub it so
// these tests assert the decision path (the fan-out is covered by notification tests).
const { notifyRequestAnswered } = vi.hoisted(() => ({
  notifyRequestAnswered: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/lib/notifications/write', () => ({ notifyRequestAnswered }));
vi.mock('@/lib/audit/log', () => ({ audit }));
vi.mock('@/lib/rate-limit', () => ({
  rateLimiters: { standard: {} },
  checkRateLimit: vi.fn().mockResolvedValue(null),
}));
vi.mock('@/lib/api/csrf', () => ({ assertSameOrigin: () => null }));

import { POST as approve } from '../approve/route';
import { POST as deny } from '../deny/route';
import { POST as buyInstead } from '../buy-instead/route';
import { POST as markSent } from '../mark-sent/route';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const CANON = '33333333-3333-4333-8333-333333333333';
const session = { userId: 'u1', organizationId: 'org-A', role: 'owner' };

function post(body: unknown) {
  return new Request('https://x/api/requests/x', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  rpc.mockReset();
  rpc.mockResolvedValue({ error: null });
  getSession.mockReset();
  getSession.mockResolvedValue(session);
  audit.mockClear();
});

describe('POST /api/requests/approve', () => {
  it('401 without a session (a guest can never approve)', async () => {
    getSession.mockResolvedValueOnce(null);
    const res = await approve(post({ requestIds: [A] }) as never);
    expect(res.status).toBe(401);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('approves each id via approve_request and audits the batch', async () => {
    const res = await approve(post({ requestIds: [A, B] }) as never);
    expect(res.status).toBe(200);
    expect(rpc).toHaveBeenCalledWith('approve_request', { p_request: A });
    expect(rpc).toHaveBeenCalledWith('approve_request', { p_request: B });
    expect(audit).toHaveBeenCalledWith(session, 'request_approved', expect.anything());
    const body = (await res.json()) as { data: { approved: number } };
    expect(body.data.approved).toBe(2);
  });

  it('surfaces a curated rejection as 409 only when EVERY id failed', async () => {
    rpc.mockResolvedValue({ error: { message: 'invalid: request is not open (approved)' } });
    const res = await approve(post({ requestIds: [A] }) as never);
    expect(res.status).toBe(409);
  });

  it('still 200s a partial batch (some approved, some already-decided) and reports the tally', async () => {
    rpc
      .mockResolvedValueOnce({ error: null })
      .mockResolvedValueOnce({ error: { message: 'invalid: request is not open (denied)' } });
    const res = await approve(post({ requestIds: [A, B] }) as never);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: { approved: number; requested: number; failed: number };
    };
    expect(body.data).toEqual({ approved: 1, requested: 2, failed: 1 });
  });

  it('404s when every id is not found (cross-org / missing)', async () => {
    rpc.mockResolvedValue({ error: { message: 'not found: request' } });
    const res = await approve(post({ requestIds: [A] }) as never);
    expect(res.status).toBe(404);
  });
});

describe('POST /api/requests/deny', () => {
  it('requires a non-empty reason before hitting the DB', async () => {
    const res = await deny(post({ requestId: A, reason: '   ' }) as never);
    expect(res.status).toBe(422);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('denies with the reason via deny_request and audits it', async () => {
    const res = await deny(post({ requestId: A, reason: 'Out of stock at the hub' }) as never);
    expect(res.status).toBe(200);
    expect(rpc).toHaveBeenCalledWith('deny_request', {
      p_request: A,
      p_reason: 'Out of stock at the hub',
    });
    expect(audit).toHaveBeenCalledWith(session, 'request_denied', expect.anything());
  });

  it('maps a not-found request to 404 and a curated rejection to 409', async () => {
    rpc.mockResolvedValueOnce({ error: { message: 'not found: request' } });
    expect((await deny(post({ requestId: A, reason: 'x' }) as never)).status).toBe(404);
    rpc.mockResolvedValueOnce({ error: { message: 'invalid: request is not open (approved)' } });
    expect((await deny(post({ requestId: A, reason: 'x' }) as never)).status).toBe(409);
  });
});

describe('POST /api/requests/mark-sent', () => {
  it('401 without a session', async () => {
    getSession.mockResolvedValueOnce(null);
    const res = await markSent(post({ requestIds: [A] }) as never);
    expect(res.status).toBe(401);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('marks each id sent via mark_request_sent and audits the batch (moves no counts)', async () => {
    const res = await markSent(post({ requestIds: [A, B] }) as never);
    expect(res.status).toBe(200);
    expect(rpc).toHaveBeenCalledWith('mark_request_sent', { p_request: A });
    expect(rpc).toHaveBeenCalledWith('mark_request_sent', { p_request: B });
    expect(audit).toHaveBeenCalledWith(session, 'request_sent', expect.anything());
    const body = (await res.json()) as { data: { sent: number; failed: number } };
    expect(body.data).toEqual({ sent: 2, requested: 2, failed: 0 });
  });

  it('still 200s a partial batch (some already sent) and reports the tally', async () => {
    rpc.mockResolvedValueOnce({ error: null }).mockResolvedValueOnce({
      error: { message: 'invalid: request is not approved (in_transit)' },
    });
    const res = await markSent(post({ requestIds: [A, B] }) as never);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { sent: number; failed: number } };
    expect(body.data).toEqual({ sent: 1, requested: 2, failed: 1 });
  });
});

describe('POST /api/requests/buy-instead', () => {
  it('closes the request as a denial carrying the buy reason', async () => {
    const res = await buyInstead(
      post({ requestId: A, canonicalItemId: CANON, quantity: 12 }) as never,
    );
    expect(res.status).toBe(200);
    expect(rpc).toHaveBeenCalledWith('deny_request', expect.objectContaining({ p_request: A }));
    const call = rpc.mock.calls[0]![1] as { p_reason: string };
    expect(call.p_reason.toLowerCase()).toContain('buying instead');
    expect(audit).toHaveBeenCalledWith(
      session,
      'request_denied',
      expect.objectContaining({ metadata: expect.objectContaining({ buyInstead: true }) }),
    );
  });

  it('hides an unexpected RPC failure behind a 500', async () => {
    rpc.mockResolvedValueOnce({ error: { message: 'deadlock on relation 999' } });
    const res = await buyInstead(
      post({ requestId: A, canonicalItemId: CANON, quantity: 12 }) as never,
    );
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).not.toContain('deadlock');
  });

  it('maps a not-found request to 404 and a curated rejection (already decided) to 409', async () => {
    rpc.mockResolvedValueOnce({ error: { message: 'not found: request' } });
    expect(
      (await buyInstead(post({ requestId: A, canonicalItemId: CANON, quantity: 12 }) as never))
        .status,
    ).toBe(404);
    rpc.mockResolvedValueOnce({ error: { message: 'invalid: request is not open (approved)' } });
    expect(
      (await buyInstead(post({ requestId: A, canonicalItemId: CANON, quantity: 12 }) as never))
        .status,
    ).toBe(409);
  });
});
