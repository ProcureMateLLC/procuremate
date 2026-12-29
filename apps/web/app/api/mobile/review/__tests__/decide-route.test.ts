import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';
import type * as ReviewDecideModule from '@/lib/review/decide';

const mocks = vi.hoisted(() => ({
  checkRateLimit: vi.fn(),
  createClient: vi.fn(),
  getSession: vi.fn(),
  requireUnlockedWorkspace: vi.fn(),
  loadMobileReviewItem: vi.fn(),
  loadMobileReviewPage: vi.fn(),
  decideReview: vi.fn(),
  scheduleRefresh: vi.fn(),
  capabilities: { review_decision: true },
}));
const client = vi.hoisted(() => ({ from: vi.fn(), rpc: vi.fn() }));

vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/billing/guard', () => ({
  requireUnlockedWorkspace: mocks.requireUnlockedWorkspace,
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/mobile/bootstrap', () => ({ MOBILE_SERVER_CAPABILITIES: mocks.capabilities }));
vi.mock('@/lib/notifications/review-alert', () => ({
  scheduleReviewNoticeRefresh: mocks.scheduleRefresh,
}));
vi.mock('@/lib/review/load', () => ({
  loadMobileReviewPage: mocks.loadMobileReviewPage,
  loadMobileReviewItem: mocks.loadMobileReviewItem,
}));
// Only the seam's entry point is faked — the real schema and error class stay,
// so a drift between the contract and what the route accepts fails here.
vi.mock('@/lib/review/decide', async (importOriginal) => ({
  ...(await importOriginal<typeof ReviewDecideModule>()),
  decideReview: mocks.decideReview,
}));

import { MAX_INFERENCE_DELTA_QUANTITY } from '@/lib/agent/limits';
import { ReviewDecisionError, rpcRefusal } from '@/lib/review/decide';
import { POST } from '../[source]/[id]/route';

const REVIEW_ID = '11111111-1111-4111-8111-111111111111';
const ITEM_ID = '33333333-3333-4333-8333-333333333333';

const REJECT = { action: 'reject' };
const APPROVE_ITEMS = {
  action: 'approve_items',
  items: [{ source_index: 0, inventory_item_id: ITEM_ID, quantity: -2 }],
};
const APPROVE = {
  action: 'approve',
  detections: [{ inventory_item_id: ITEM_ID, quantity: 3, confidence: 0.9, user_confirmed: true }],
};

function request(body: unknown, version = String(MOBILE_API_VERSION)): NextRequest {
  return new Request('https://api.procuremate.ai/api/mobile/review/inference_result/x', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-ProcureMate-Mobile-Version': version },
    body: JSON.stringify(body),
  }) as NextRequest;
}

function target(source = 'inference_result', id = REVIEW_ID) {
  return { params: Promise.resolve({ source, id }) };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.capabilities.review_decision = true;
  mocks.getSession.mockResolvedValue({
    userId: 'user-1',
    organizationId: 'org-1',
    role: 'manager',
  });
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.requireUnlockedWorkspace.mockResolvedValue(null);
  mocks.createClient.mockResolvedValue(client);
  mocks.decideReview.mockResolvedValue({ status: 'rejected' });
});

describe('POST /api/mobile/review/[source]/[id]', () => {
  it('hands a reject to the seam with the session and the parsed target', async () => {
    const response = await POST(request(REJECT), target());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, data: { status: 'rejected' } });
    expect(mocks.decideReview).toHaveBeenCalledWith(client, {
      organizationId: 'org-1',
      userId: 'user-1',
      source: 'inference_result',
      id: REVIEW_ID,
      decision: REJECT,
    });
  });

  it('hands a per-item approve through', async () => {
    mocks.decideReview.mockResolvedValue({ status: 'approved' });
    const response = await POST(request(APPROVE_ITEMS), target());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, data: { status: 'approved' } });
    expect(mocks.decideReview).toHaveBeenCalledWith(
      client,
      expect.objectContaining({ decision: APPROVE_ITEMS }),
    );
  });

  it('hands a whole-capture approve through with its source', async () => {
    mocks.decideReview.mockResolvedValue({ status: 'approved' });
    const response = await POST(request(APPROVE), target('camera_event'));

    expect(response.status).toBe(200);
    expect(mocks.decideReview).toHaveBeenCalledWith(
      client,
      expect.objectContaining({ source: 'camera_event', decision: APPROVE }),
    );
  });

  it('refuses without a session', async () => {
    mocks.getSession.mockResolvedValue(null);
    const response = await POST(request(REJECT), target());

    expect(response.status).toBe(401);
    expect(mocks.decideReview).not.toHaveBeenCalled();
  });

  it('refuses an incompatible app before spending the rate limit', async () => {
    const response = await POST(request(REJECT, '0'), target());

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'mobile_version' },
    });
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
  });

  // The flag is ON today; this pins that turning it off refuses before any
  // workspace or body work happens, so the release valve still works.
  it('refuses while review_decision is off', async () => {
    mocks.capabilities.review_decision = false;
    const response = await POST(request(REJECT), target());

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'capability_disabled' },
    });
    expect(mocks.requireUnlockedWorkspace).not.toHaveBeenCalled();
    expect(mocks.decideReview).not.toHaveBeenCalled();
  });

  it('refuses a locked workspace — deciding a review is a write', async () => {
    mocks.requireUnlockedWorkspace.mockResolvedValue(new Response(null, { status: 402 }));
    const response = await POST(request(REJECT), target());

    expect(response.status).toBe(402);
    expect(mocks.decideReview).not.toHaveBeenCalled();
  });

  it('reads an unknown source or a non-uuid id as a missing record', async () => {
    expect((await POST(request(REJECT), target('shelf_photo'))).status).toBe(404);
    expect((await POST(request(REJECT), target('inference_result', 'nope'))).status).toBe(404);
    expect(mocks.decideReview).not.toHaveBeenCalled();
  });

  it('refuses a body the contract does not describe', async () => {
    expect((await POST(request({ action: 'approve_all' }), target())).status).toBe(422);
    expect((await POST(request({ action: 'reject', why: 'x' }), target())).status).toBe(422);
    expect((await POST(request({ action: 'approve_items', items: [] }), target())).status).toBe(
      422,
    );
    expect(mocks.decideReview).not.toHaveBeenCalled();
  });

  // The clamp lives in the schema, so an over-large webcam delta is refused at
  // the route boundary rather than reaching an int4 cast in the RPC.
  it('refuses a webcam approval whose quantity exceeds the delta clamp', async () => {
    const body = {
      action: 'approve',
      detections: [
        {
          inventory_item_id: ITEM_ID,
          quantity: MAX_INFERENCE_DELTA_QUANTITY + 1,
          confidence: 0.9,
          user_confirmed: true,
        },
      ],
    };
    const response = await POST(request(body), target('camera_event'));

    expect(response.status).toBe(422);
    expect(mocks.decideReview).not.toHaveBeenCalled();
  });

  it('reports a decided record as a conflict, not a failure', async () => {
    mocks.decideReview.mockRejectedValue(
      new ReviewDecisionError('already_reviewed', 'Already reviewed'),
    );
    const response = await POST(request(REJECT), target());

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: { message: 'Already reviewed', code: 'already_reviewed' },
    });
  });

  it('maps the seam refusals onto the envelope', async () => {
    mocks.decideReview.mockRejectedValue(
      new ReviewDecisionError('forbidden', 'You cannot decide camera reviews'),
    );
    expect((await POST(request(REJECT), target())).status).toBe(403);

    mocks.decideReview.mockRejectedValue(
      new ReviewDecisionError('not_found', 'Review record not found'),
    );
    expect((await POST(request(REJECT), target())).status).toBe(404);

    mocks.decideReview.mockRejectedValue(
      new ReviewDecisionError('invalid', 'A queued detection is approved item by item'),
    );
    expect((await POST(request(REJECT), target())).status).toBe(422);
  });

  it.each([REJECT, APPROVE_ITEMS])(
    'keeps the WS5-D7 refusal answer on the phone for $action',
    async (decision) => {
      mocks.decideReview.mockRejectedValue(rpcRefusal({ message: 'forbidden: result not in org' }));
      const response = await POST(request(decision), target());
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({
        ok: false,
        error: { message: 'Already reviewed', code: 'already_reviewed' },
      });
    },
  );

  // The prefix table in respond.ts stays the one place an RPC message is read,
  // so a new `forbidden:`/`conflict:` message maps without touching this route.
  it('lets fromRpcError map a raw RPC refusal by its prefix', async () => {
    mocks.decideReview.mockRejectedValue(
      new ReviewDecisionError('rpc', 'forbidden: inventory item not in source room'),
    );
    const response = await POST(request(REJECT), target());

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: { message: 'Inventory item not in source room' },
    });
  });

  // lib/review/decide.ts rewrites the RPCs' known refusals into what to do next
  // but keeps the `conflict:` prefix; the prefix strip must hand the phone the
  // whole rewritten sentence, with the same 409 `conflict` it always had.
  it('hands a rewritten conflict sentence through whole, as a plain conflict', async () => {
    mocks.decideReview.mockRejectedValue(
      new ReviewDecisionError(
        'rpc',
        'conflict: The room does not hold that many. Correct the count on the item first, then try again.',
      ),
    );
    const response = await POST(request(REJECT), target());

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: {
        code: 'conflict',
        message:
          'The room does not hold that many. Correct the count on the item first, then try again.',
      },
    });
  });

  it('answers an approval of a reading the last shelf count includes with the plain 409', async () => {
    mocks.decideReview.mockRejectedValue(
      rpcRefusal({ message: 'conflict: movement predates starting stock' }),
    );
    const response = await POST(request(APPROVE_ITEMS), target());

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: {
        code: 'conflict',
        message:
          'This happened before the shelf was last counted, so that count already includes it. Say nothing changed to close it.',
      },
    });
  });
});

describe('the review notice after a phone decision', () => {
  it.each([
    ['inference_result', REJECT],
    ['inference_result', APPROVE_ITEMS],
    ['camera_event', REJECT],
  ])('is refreshed once for the session organization after a %s decision', async (source, body) => {
    const response = await POST(request(body), target(source));
    expect(response.status).toBe(200);
    expect(mocks.scheduleRefresh).toHaveBeenCalledExactlyOnceWith('org-1');
  });

  it('is left alone when someone else already decided the card', async () => {
    mocks.decideReview.mockRejectedValue(
      new ReviewDecisionError('already_reviewed', 'Already reviewed'),
    );
    const response = await POST(request(REJECT), target());
    expect(response.status).toBe(409);
    expect(mocks.scheduleRefresh).not.toHaveBeenCalled();
  });

  it('is left alone when the decision is refused as invalid', async () => {
    mocks.decideReview.mockRejectedValue(new ReviewDecisionError('invalid', 'Pick an item.'));
    const response = await POST(request(REJECT), target());
    expect(response.status).toBe(422);
    expect(mocks.scheduleRefresh).not.toHaveBeenCalled();
  });

  it('is left alone when the body is refused', async () => {
    const response = await POST(request({ action: 'destroy' }), target());
    expect(response.status).toBe(422);
    expect(mocks.decideReview).not.toHaveBeenCalled();
    expect(mocks.scheduleRefresh).not.toHaveBeenCalled();
  });
});
