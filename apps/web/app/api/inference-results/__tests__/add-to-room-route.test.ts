import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';
import type * as AddToRoomCommandModule from '@/lib/review/add-to-room-command';

const mocks = vi.hoisted(() => ({
  addReadingToRoom: vi.fn(),
  locked: vi.fn(),
  scheduleRefresh: vi.fn(),
  client: { from: vi.fn(), rpc: vi.fn() },
  service: { from: vi.fn() },
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: () => Promise.resolve(mocks.client) }));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: () => mocks.service }));
vi.mock('@/lib/auth/session', () => ({
  getSession: () =>
    Promise.resolve({ userId: 'u-1', organizationId: 'o-1', vertical: 'nursing_home' }),
}));
vi.mock('@/lib/billing/guard', () => ({ requireUnlockedWorkspace: mocks.locked }));
vi.mock('@/lib/notifications/review-alert', () => ({
  scheduleReviewNoticeRefresh: mocks.scheduleRefresh,
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/review/add-to-room-command', async (importOriginal) => ({
  ...(await importOriginal<typeof AddToRoomCommandModule>()),
  addReadingToRoom: mocks.addReadingToRoom,
}));

import { POST } from '../[id]/add-to-room/route';
import { AddToRoomError } from '@/lib/review/add-to-room-command';
import { ReviewDecisionError } from '@/lib/review/decide';

const RESULT = '22222222-2222-4222-8222-222222222222';
const ITEM = '11111111-1111-4111-8111-111111111111';

function post(body: unknown, id: string = RESULT, origin?: string) {
  const req = new Request(`http://test/api/inference-results/${id}/add-to-room`, {
    method: 'POST',
    headers: { host: 'test', ...(origin ? { origin } : {}) },
    body: JSON.stringify(body),
  });
  return POST(req as unknown as NextRequest, { params: Promise.resolve({ id }) });
}

const BODY = { display_name: 'Listerine Cool Mint', quantity_on_shelf: 4 };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.locked.mockResolvedValue(null);
  mocks.addReadingToRoom.mockResolvedValue({
    outcome: 'added',
    inventory_item_id: ITEM,
    display_name: 'Listerine Cool Mint',
    quantity_on_hand: 4,
    replayed: false,
  });
});

describe('POST /api/inference-results/[id]/add-to-room', () => {
  it('rejects a cross-origin request before authentication or any work', async () => {
    const res = await post(BODY, RESULT, 'https://evil.example');
    expect(res.status).toBe(403);
    expect(mocks.addReadingToRoom).not.toHaveBeenCalled();
  });

  it('answers a malformed id as a missing detection', async () => {
    const res = await post(BODY, 'not-a-uuid');
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ ok: false, error: { code: 'not_found' } });
  });

  it.each([
    { display_name: 'Rinse', quantity_on_shelf: -1 },
    { display_name: '', quantity_on_shelf: 1 },
    { display_name: 'Rinse', quantity_on_shelf: 1, source_index: 0 },
  ])('refuses the body %o with a 422', async (body) => {
    const res = await post(body);
    expect(res.status).toBe(422);
    expect(mocks.addReadingToRoom).not.toHaveBeenCalled();
  });

  it('returns a locked workspace’s own answer', async () => {
    mocks.locked.mockResolvedValue(new Response('locked', { status: 402 }));
    const res = await post(BODY);
    expect(res.status).toBe(402);
    expect(mocks.addReadingToRoom).not.toHaveBeenCalled();
  });

  it('adds through the session client, the service client only for the shared catalog', async () => {
    const res = await post({ display_name: '  Listerine Cool Mint ', quantity_on_shelf: 4 });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      data: {
        outcome: 'added',
        inventory_item_id: ITEM,
        display_name: 'Listerine Cool Mint',
        quantity_on_hand: 4,
        replayed: false,
      },
    });
    expect(mocks.addReadingToRoom).toHaveBeenCalledWith(mocks.client, mocks.service, {
      organizationId: 'o-1',
      vertical: 'nursing_home',
      userId: 'u-1',
      resultId: RESULT,
      displayName: 'Listerine Cool Mint',
      quantityOnShelf: 4,
      countFromCamera: false,
    });
  });

  it('passes an already-on-the-list answer through as a 200 with the row', async () => {
    mocks.addReadingToRoom.mockResolvedValue({
      outcome: 'already_on_list',
      inventory_item_id: ITEM,
      display_name: 'Acme Rinse',
      added_after_reading: false,
      message: 'Acme Rinse is already on Supply room’s list. Pick it in the list below.',
    });
    const res = await post(BODY);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      ok: true,
      data: { outcome: 'already_on_list', inventory_item_id: ITEM },
    });
  });

  it('answers a reading someone already decided with 409 already_reviewed', async () => {
    mocks.addReadingToRoom.mockRejectedValue(
      new ReviewDecisionError('already_reviewed', 'Already reviewed'),
    );
    const res = await post(BODY);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      ok: false,
      error: { message: 'Already reviewed', code: 'already_reviewed' },
    });
  });

  it('maps the RPC’s refusals through the shared prefix table', async () => {
    mocks.addReadingToRoom.mockRejectedValue(
      new ReviewDecisionError(
        'rpc',
        'conflict: That room was removed. Say nothing changed to close this.',
      ),
    );
    const res = await post(BODY);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      ok: false,
      error: {
        code: 'conflict',
        message: 'That room was removed. Say nothing changed to close this.',
      },
    });
  });

  it('sends its own refusals with their status and code', async () => {
    mocks.addReadingToRoom.mockRejectedValue(
      new AddToRoomError(503, 'not_available', 'Not available yet.'),
    );
    const res = await post(BODY);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      ok: false,
      error: { message: 'Not available yet.', code: 'not_available' },
    });
  });
});

it('keeps the existing 409 count_needed envelope for an added-since refusal', async () => {
  const message = 'You added Soap to Supply. Close this without changing any count.';
  mocks.addReadingToRoom.mockRejectedValue(new AddToRoomError(409, 'count_needed', message));
  const response = await post(BODY);
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ ok: false, error: { code: 'count_needed', message } });
});

describe('the review notice after an add', () => {
  it('is refreshed once for the session organization when the product was added', async () => {
    const res = await post(BODY);
    expect(res.status).toBe(200);
    expect(mocks.scheduleRefresh).toHaveBeenCalledExactlyOnceWith('o-1');
  });

  it('is left alone when the product was already on the list and nothing was written', async () => {
    mocks.addReadingToRoom.mockResolvedValue({
      outcome: 'already_on_list',
      inventory_item_id: ITEM,
      display_name: 'Acme Rinse',
      added_after_reading: false,
      message: 'Acme Rinse is already on Supply room’s list. Pick it in the list below.',
    });
    const res = await post(BODY);
    expect(res.status).toBe(200);
    expect(mocks.scheduleRefresh).not.toHaveBeenCalled();
  });

  it.each([
    ['already reviewed', new ReviewDecisionError('already_reviewed', 'Already reviewed'), 409],
    ['a count it cannot vouch for', new AddToRoomError(409, 'count_needed', 'Count it.'), 409],
  ])('is left alone when the add is refused (%s)', async (_label, error, status) => {
    mocks.addReadingToRoom.mockRejectedValue(error);
    const res = await post(BODY);
    expect(res.status).toBe(status);
    expect(mocks.scheduleRefresh).not.toHaveBeenCalled();
  });

  it('is left alone when the body is refused', async () => {
    const res = await post({ display_name: '', quantity_on_shelf: 1 });
    expect(res.status).toBe(422);
    expect(mocks.scheduleRefresh).not.toHaveBeenCalled();
  });
});
