import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';
import type * as CountFromReviewModule from '@/lib/review/count-from-review';

const mocks = vi.hoisted(() => ({
  countFromReview: vi.fn(),
  locked: vi.fn(),
  limited: vi.fn(),
  session: vi.fn(),
  scheduleRefresh: vi.fn(),
  client: { from: vi.fn(), rpc: vi.fn() },
}));
vi.mock('@/lib/notifications/review-alert', () => ({
  scheduleReviewNoticeRefresh: mocks.scheduleRefresh,
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: () => Promise.resolve(mocks.client) }));
vi.mock('@/lib/auth/session', () => ({ getSession: mocks.session }));
vi.mock('@/lib/billing/guard', () => ({ requireUnlockedWorkspace: mocks.locked }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.limited,
  rateLimiters: { standard: { name: 'standard' } },
}));
vi.mock('@/lib/review/count-from-review', async (importOriginal) => ({
  ...(await importOriginal<typeof CountFromReviewModule>()),
  countFromReview: mocks.countFromReview,
}));

import { POST } from '../[id]/count/route';
import { ScanCommitError } from '@/lib/inventory/scan-commit-command';
import { CountFromReviewError } from '@/lib/review/count-from-review';
import { ReviewDecisionError } from '@/lib/review/decide';

const RESULT = '22222222-2222-4222-8222-222222222222';
const ITEM = '11111111-1111-4111-8111-111111111111';
const BODY = { inventory_item_id: ITEM, counted_quantity: 6 };

function post(body: unknown, id: string = RESULT, origin?: string) {
  const req = new Request(`http://test/api/inference-results/${id}/count`, {
    method: 'POST',
    headers: { host: 'test', ...(origin ? { origin } : {}) },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return POST(req as unknown as NextRequest, { params: Promise.resolve({ id }) });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.session.mockResolvedValue({ userId: 'u-1', organizationId: 'o-1' });
  mocks.locked.mockResolvedValue(null);
  mocks.limited.mockResolvedValue(null);
  mocks.countFromReview.mockResolvedValue({
    status: 'counted',
    quantityOnHand: 6,
    replayed: false,
  });
});

describe('POST /api/inference-results/[id]/count', () => {
  it('rejects a cross-origin request before authentication or any work', async () => {
    const res = await post(BODY, RESULT, 'https://evil.example');
    expect(res.status).toBe(403);
    expect(mocks.session).not.toHaveBeenCalled();
    expect(mocks.countFromReview).not.toHaveBeenCalled();
  });

  it('refuses a request without a session', async () => {
    mocks.session.mockResolvedValue(null);
    const res = await post(BODY);
    expect(res.status).toBe(401);
    expect(mocks.countFromReview).not.toHaveBeenCalled();
  });

  it('returns a locked workspace’s own answer', async () => {
    mocks.locked.mockResolvedValue(new Response('locked', { status: 402 }));
    const res = await post(BODY);
    expect(res.status).toBe(402);
    expect(mocks.countFromReview).not.toHaveBeenCalled();
  });

  it('rate limits per person on the standard limiter', async () => {
    mocks.limited.mockResolvedValue(new Response('slow down', { status: 429 }));
    const res = await post(BODY);
    expect(res.status).toBe(429);
    expect(mocks.limited).toHaveBeenCalledWith({ name: 'standard' }, 'u-1');
    expect(mocks.countFromReview).not.toHaveBeenCalled();
  });

  it('answers a malformed id as a missing detection', async () => {
    const res = await post(BODY, 'not-a-uuid');
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ ok: false, error: { code: 'not_found' } });
  });

  it.each([
    { inventory_item_id: ITEM, counted_quantity: -1 },
    { inventory_item_id: ITEM, counted_quantity: 1.5 },
    { inventory_item_id: ITEM, counted_quantity: '6' },
    { inventory_item_id: 'item', counted_quantity: 6 },
    { inventory_item_id: ITEM, counted_quantity: 6, quantity_delta: -1 },
  ])('refuses the body %o with a 422', async (body) => {
    const res = await post(body);
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ ok: false, error: { code: 'validation_error' } });
    expect(mocks.countFromReview).not.toHaveBeenCalled();
  });

  it('counts through the session client and answers in the envelope', async () => {
    const res = await post(BODY);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      data: { status: 'counted', quantity_on_hand: 6, replayed: false },
    });
    expect(mocks.countFromReview).toHaveBeenCalledWith(mocks.client, {
      organizationId: 'o-1',
      userId: 'u-1',
      resultId: RESULT,
      inventoryItemId: ITEM,
      countedQuantity: 6,
    });
  });

  it('refreshes the review notice once after a count closes the reading', async () => {
    const res = await post(BODY);
    expect(res.status).toBe(200);
    expect(mocks.scheduleRefresh).toHaveBeenCalledExactlyOnceWith('o-1');
  });

  it.each([
    ['the command', new CountFromReviewError(409, 'already_reviewed', 'Already reviewed')],
    ['the count seam', new ScanCommitError('not found: inventory item')],
    ['the reject', new ReviewDecisionError('rpc', 'forbidden: capability')],
  ])('leaves the review notice alone when %s refuses', async (_name, error) => {
    mocks.countFromReview.mockRejectedValue(error);
    await post(BODY);
    expect(mocks.scheduleRefresh).not.toHaveBeenCalled();
  });

  it('leaves the review notice alone when the body is refused', async () => {
    await post({ inventory_item_id: ITEM, counted_quantity: -1 });
    expect(mocks.scheduleRefresh).not.toHaveBeenCalled();
  });

  it('answers a replay as a 200 that says so, and still refreshes the review notice', async () => {
    mocks.countFromReview.mockResolvedValue({
      status: 'counted',
      quantityOnHand: 6,
      replayed: true,
    });
    const res = await post(BODY);
    expect(await res.json()).toMatchObject({ ok: true, data: { replayed: true } });
    // The refresh is idempotent, and the first copy's may never have run.
    expect(mocks.scheduleRefresh).toHaveBeenCalledExactlyOnceWith('o-1');
  });

  it('sends the command’s own refusals with their status and code', async () => {
    mocks.countFromReview.mockRejectedValue(
      new CountFromReviewError(403, 'forbidden', 'You can’t count stock here. Ask a manager.'),
    );
    const res = await post(BODY);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      ok: false,
      error: { message: 'You can’t count stock here. Ask a manager.', code: 'forbidden' },
    });
  });

  it('maps the count seam’s refusals through the shared prefix table', async () => {
    mocks.countFromReview.mockRejectedValue(new ScanCommitError('not found: inventory item'));
    const res = await post(BODY);
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ ok: false, error: { code: 'not_found' } });
  });

  it('answers a reading someone already decided with 409 already_reviewed', async () => {
    mocks.countFromReview.mockRejectedValue(
      new ReviewDecisionError('already_reviewed', 'Already reviewed'),
    );
    const res = await post(BODY);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      ok: false,
      error: { message: 'Already reviewed', code: 'already_reviewed' },
    });
  });

  it('maps the reject RPC’s other refusals through the shared prefix table', async () => {
    mocks.countFromReview.mockRejectedValue(
      new ReviewDecisionError('rpc', 'forbidden: capability'),
    );
    const res = await post(BODY);
    expect(res.status).toBe(403);
  });
});
