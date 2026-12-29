import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';

const mocks = vi.hoisted(() => ({
  approveRequests: vi.fn(),
  checkRateLimit: vi.fn(),
  createClient: vi.fn(),
  denyRequest: vi.fn(),
  getSession: vi.fn(),
  getIdempotent: vi.fn(),
  putIdempotent: vi.fn(),
  receiveRequest: vi.fn(),
  requireUnlockedWorkspace: vi.fn(),
  sendRequests: vi.fn(),
}));
const limiter = vi.hoisted(() => ({}));
const client = vi.hoisted(() => ({ from: vi.fn(), rpc: vi.fn() }));

vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/api/idempotency', () => ({
  getIdempotent: mocks.getIdempotent,
  idempotencyKey: (request: Request) => request.headers.get('x-client-request-id'),
  putIdempotent: mocks.putIdempotent,
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: limiter },
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/billing/guard', () => ({
  requireUnlockedWorkspace: mocks.requireUnlockedWorkspace,
}));
vi.mock('@/lib/requests/commands', async () => ({
  ...(await vi.importActual('@/lib/requests/commands')),
  approveRequests: mocks.approveRequests,
  denyRequest: mocks.denyRequest,
  receiveRequest: mocks.receiveRequest,
  sendRequests: mocks.sendRequests,
}));

import { RequestDecisionError } from '@/lib/requests/commands';
import { POST as approve } from '../approve/route';
import { POST as decline } from '../decline/route';
import { POST as receive } from '../receive/route';
import { POST as send } from '../send/route';

const id = '11111111-1111-4111-8111-111111111111';
const session = {
  userId: 'user-1',
  email: 'alex@example.com',
  organizationId: 'org-1',
  organizationName: 'Harbor',
  role: 'staff',
  vertical: 'homeless_shelter',
} as const;
const context = { params: Promise.resolve({ id }) };

function request(
  body: unknown = {},
  version = String(MOBILE_API_VERSION),
  clientRequestId?: string,
): NextRequest {
  return new Request('https://api.procuremate.ai/api/mobile/requests/id/action', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'https://attacker.example',
      'X-ProcureMate-Mobile-Version': version,
      ...(clientRequestId === undefined ? {} : { 'X-Client-Request-Id': clientRequestId }),
    },
    body: JSON.stringify(body),
  }) as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSession.mockResolvedValue(session);
  mocks.getIdempotent.mockResolvedValue(null);
  mocks.putIdempotent.mockResolvedValue(undefined);
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.requireUnlockedWorkspace.mockResolvedValue(null);
  mocks.createClient.mockResolvedValue(client);
  mocks.approveRequests.mockResolvedValue({ applied: 1, requested: 1, failed: 0 });
  mocks.denyRequest.mockResolvedValue({ denied: true });
  mocks.receiveRequest.mockResolvedValue({
    requestId: id,
    receivedQuantity: 4,
    transferId: '22222222-2222-4222-8222-222222222222',
  });
  mocks.sendRequests.mockResolvedValue({ applied: 1, requested: 1, failed: 0 });
});

describe('mobile request command guards', () => {
  it('authenticates, versions, and rate limits before command execution', async () => {
    mocks.getSession.mockResolvedValueOnce(null);
    expect((await approve(request(), context)).status).toBe(401);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();

    mocks.getSession.mockResolvedValueOnce(session);
    expect((await approve(request({}, '0'), context)).status).toBe(409);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();

    mocks.checkRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect((await approve(request(), context)).status).toBe(429);
    expect(mocks.createClient).not.toHaveBeenCalled();

    // Requests move stock (send/receive) — a billing-locked workspace is
    // refused before any command executes, like every other mobile stock write.
    mocks.requireUnlockedWorkspace.mockResolvedValueOnce(new Response(null, { status: 402 }));
    expect((await send(request(), context)).status).toBe(402);
    expect(mocks.createClient).not.toHaveBeenCalled();
    expect(mocks.sendRequests).not.toHaveBeenCalled();
  });

  it('rejects malformed IDs and identity fields without executing', async () => {
    expect(
      (
        await approve(request(), {
          params: Promise.resolve({ id: 'not-a-uuid' }),
        })
      ).status,
    ).toBe(422);
    expect((await approve(request({ organizationId: 'other' }), context)).status).toBe(422);
    expect(mocks.approveRequests).not.toHaveBeenCalled();
  });
});

describe('mobile request commands', () => {
  it('uses the shared approval and send commands with server session scope', async () => {
    const approved = await approve(request(), context);
    const sent = await send(request(), context);

    expect(mocks.approveRequests).toHaveBeenCalledWith(client, session, [id]);
    expect(mocks.sendRequests).toHaveBeenCalledWith(client, session, [id]);
    await expect(approved.json()).resolves.toEqual({
      ok: true,
      data: { action: 'approve', requestId: id, applied: 1, requested: 1, failed: 0 },
    });
    await expect(sent.json()).resolves.toEqual({
      ok: true,
      data: { action: 'send', requestId: id, applied: 1, requested: 1, failed: 0 },
    });
  });

  it('requires and trims a denial reason', async () => {
    expect((await decline(request({ reason: '   ' }), context)).status).toBe(422);
    expect(mocks.denyRequest).not.toHaveBeenCalled();

    const response = await decline(request({ reason: '  Stock unavailable  ' }), context);
    expect(mocks.denyRequest).toHaveBeenCalledWith(client, session, {
      requestId: id,
      reason: 'Stock unavailable',
    });
    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: { action: 'decline', requestId: id, denied: true },
    });
  });

  it('validates and executes a signed-in receipt without accepting room or org scope', async () => {
    expect((await receive(request({ receivedQuantity: -1 }), context)).status).toBe(422);
    expect(
      (
        await receive(
          request({ receivedQuantity: 4, organizationId: 'other', roomId: 'other' }),
          context,
        )
      ).status,
    ).toBe(422);
    expect(mocks.receiveRequest).not.toHaveBeenCalled();

    const response = await receive(request({ receivedQuantity: 4 }), context);
    expect(mocks.receiveRequest).toHaveBeenCalledWith(client, session, {
      requestId: id,
      receivedQuantity: 4,
    });
    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: {
        requestId: id,
        receivedQuantity: 4,
        transferId: '22222222-2222-4222-8222-222222222222',
      },
    });
  });

  it('replays a completed command without repeating the mutation', async () => {
    const receipt = {
      action: 'approve',
      requestId: id,
      applied: 1,
      requested: 1,
      failed: 0,
    } as const;
    mocks.getIdempotent.mockResolvedValueOnce(receipt);
    const response = await approve(
      request({}, String(MOBILE_API_VERSION), 'approve-retry'),
      context,
    );

    await expect(response.json()).resolves.toEqual({ ok: true, data: receipt });
    expect(mocks.getIdempotent).toHaveBeenCalledWith(
      'org-1',
      'request-command:/api/mobile/requests/id/action:approve-retry',
    );
    expect(mocks.approveRequests).not.toHaveBeenCalled();
    expect(mocks.putIdempotent).not.toHaveBeenCalled();
  });
});

/**
 * Retry behaviour on a flaky handheld link.
 *
 * The four RPCs already refuse to act twice — each takes `select ... for update`
 * and only transitions from one exact state — so nothing here is preventing a
 * double write. What it prevents is telling someone their completed action
 * failed: tap Approve, lose the response, tap again, and the honest answer is
 * "approved", not "request is not open (approved)".
 */
describe('mobile request command replay', () => {
  /** A client whose `stock_requests` read reports one status. */
  function statusClient(status: string, receivedQuantity: number | null = null) {
    const builder = {
      select: () => builder,
      eq: () => builder,
      maybeSingle: () =>
        Promise.resolve({ data: { status, received_quantity: receivedQuantity }, error: null }),
    };
    return { from: () => builder, rpc: vi.fn() };
  }

  it('reports an already-approved request as approved rather than a conflict', async () => {
    mocks.createClient.mockResolvedValue(statusClient('approved'));
    mocks.approveRequests.mockRejectedValueOnce(
      new RequestDecisionError('invalid: request is not open (approved)'),
    );

    const response = await approve(request(), context);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: { action: 'approve', requestId: id, applied: 1, requested: 1, failed: 0 },
    });
  });

  it('reports an already-sent request as sent', async () => {
    mocks.createClient.mockResolvedValue(statusClient('in_transit'));
    mocks.sendRequests.mockRejectedValueOnce(
      new RequestDecisionError('invalid: request is not approved (in_transit)'),
    );

    const response = await send(request(), context);
    expect(response.status).toBe(200);
  });

  it('replays a receive with the quantity that was actually recorded', async () => {
    mocks.createClient.mockResolvedValue(statusClient('received', 7));
    mocks.receiveRequest.mockRejectedValueOnce(
      new RequestDecisionError('invalid: request is not in transit (received)'),
    );

    const response = await receive(request({ receivedQuantity: 4 }), context);

    expect(response.status).toBe(200);
    // 7, not the 4 this attempt sent: the first attempt is the one that counted.
    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: { requestId: id, receivedQuantity: 7, transferId: null },
    });
  });

  it('reports an already-declined request as declined', async () => {
    mocks.createClient.mockResolvedValue(statusClient('denied'));
    mocks.denyRequest.mockRejectedValueOnce(
      new RequestDecisionError('invalid: request is not open (denied)'),
    );

    const response = await decline(request({ reason: 'No stock' }), context);
    expect(response.status).toBe(200);
  });

  // The point of reading the row instead of trusting the retry: a request that
  // went the OTHER way must still surface as a conflict.
  it('still refuses to call a denial an approval', async () => {
    mocks.createClient.mockResolvedValue(statusClient('denied'));
    mocks.approveRequests.mockRejectedValueOnce(
      new RequestDecisionError('invalid: request is not open (denied)'),
    );

    const response = await approve(request(), context);
    expect(response.status).not.toBe(200);
  });

  it('still refuses a command on a request nobody has acted on', async () => {
    mocks.createClient.mockResolvedValue(statusClient('requested'));
    mocks.sendRequests.mockRejectedValueOnce(
      new RequestDecisionError('invalid: request is not approved (requested)'),
    );

    const response = await send(request(), context);
    expect(response.status).not.toBe(200);
  });
});
